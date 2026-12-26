import { createServer,type IncomingMessage,type ServerResponse } from 'node:http';
import { randomUUID,timingSafeEqual } from 'node:crypto';
import { WebSocketServer,WebSocket } from 'ws';
import { decodeRelayFrame,encodeRelayFrame,MAX_RELAY_BODY_BYTES,RELAY_HEARTBEAT_MS,type RelayMessage,safeHeaders } from './protocol.js';
function authorized(value:string|undefined,secret:string){if(!value?.startsWith('Bearer '))return false;const a=Buffer.from(value.slice(7)),b=Buffer.from(secret);return a.length===b.length&&timingSafeEqual(a,b);}
function errorResponse(res:ServerResponse,status:number,error:string){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({error}));}
function readBody(req:IncomingMessage):Promise<Buffer>{return new Promise((resolve,reject)=>{const chunks:Buffer[]=[];let size=0;req.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>MAX_RELAY_BODY_BYTES){reject(new Error('Request body exceeds relay limit.'));req.destroy();return;}chunks.push(chunk);});req.once('end',()=>resolve(Buffer.concat(chunks)));req.once('error',reject);});}
export function startRelayGateway(){
 const secret=process.env.MYRIAD_RELAY_SECRET||'',host=process.env.MYRIAD_RELAY_HOST||'127.0.0.1',port=Number(process.env.MYRIAD_RELAY_PORT||8787);
 if(Buffer.byteLength(secret)<32)throw new Error('MYRIAD_RELAY_SECRET must be at least 32 bytes.');
 const pending=new Map<string,{response:ServerResponse;timer:ReturnType<typeof setTimeout>;started:boolean}>();const MAX_PENDING_REQUESTS=8;let agent:WebSocket|undefined;let lastSeen=0;
 const server=createServer(async(req,res)=>{
  if(req.url==='/health'){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({status:'ok',agentConnected:agent?.readyState===WebSocket.OPEN,agentLastSeen:lastSeen||null}));return;}
  if(!agent||agent.readyState!==WebSocket.OPEN){errorResponse(res,503,'Myriad Commander device is offline. Start mcmd on the device.');return;}
  if(pending.size>=MAX_PENDING_REQUESTS){errorResponse(res,503,'Relay is at its concurrent request limit. Retry shortly.');return;}
  let body:Buffer;try{body=await readBody(req);}catch(error){if(!res.headersSent)errorResponse(res,413,error instanceof Error?error.message:'Request too large.');return;}
  const id=randomUUID(),timeoutMs=req.method==='GET'?24*60*60*1000:300000;
  const timer=setTimeout(()=>{pending.delete(id);if(!res.headersSent)errorResponse(res,504,'Myriad Commander did not respond before the relay timeout.');else res.destroy();},timeoutMs);
  pending.set(id,{response:res,timer,started:false});res.on('close',()=>{const entry=pending.get(id);if(entry){clearTimeout(entry.timer);pending.delete(id);if(agent?.readyState===WebSocket.OPEN)agent.send(encodeRelayFrame({type:'cancel',id}),{binary:true});}});
  try{agent.send(encodeRelayFrame({type:'request',id,method:req.method||'GET',path:req.url||'/',headers:safeHeaders(req.headers)},body),{binary:true});}
  catch{clearTimeout(timer);pending.delete(id);if(!res.headersSent)errorResponse(res,503,'Relay connection was interrupted.');}
 });
 const sockets=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:MAX_RELAY_BODY_BYTES+65536});
 server.on('upgrade',(req,socket,head)=>{if(req.url!=='/agent'||!authorized(req.headers.authorization,secret)){socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');socket.destroy();return;}sockets.handleUpgrade(req,socket,head,ws=>sockets.emit('connection',ws,req));});
 sockets.on('connection',ws=>{
  if(agent&&agent.readyState===WebSocket.OPEN)agent.close(4001,'Replaced by a newer authenticated connection.');agent=ws;lastSeen=Date.now();ws.on('pong',()=>{lastSeen=Date.now();});
  ws.on('message',raw=>{lastSeen=Date.now();let decoded:{message:RelayMessage;body:Buffer};try{decoded=decodeRelayFrame(raw as Buffer);}catch{return;}const message=decoded.message;const entry=pending.get(message.id);if(!entry)return;
   if(message.type==='error'){pending.delete(message.id);clearTimeout(entry.timer);if(entry.response.headersSent)entry.response.destroy();else errorResponse(entry.response,502,message.message);return;}
   if(message.type==='response-start'){entry.started=true;entry.response.writeHead(message.status,{...message.headers,'cache-control':'no-store'});return;}
   if(message.type==='response-chunk'){if(!entry.started){pending.delete(message.id);clearTimeout(entry.timer);errorResponse(entry.response,502,'Relay sent a response body before response headers.');return;}if(decoded.body.length)entry.response.write(decoded.body);return;}
   if(message.type==='response-end'){pending.delete(message.id);clearTimeout(entry.timer);if(!entry.response.destroyed)entry.response.end();return;}
  });
  ws.once('close',()=>{if(agent===ws)agent=undefined;for(const [id,entry] of pending){clearTimeout(entry.timer);if(!entry.response.headersSent&&!entry.response.destroyed)errorResponse(entry.response,503,'Myriad Commander device disconnected.');else entry.response.destroy();pending.delete(id);}});
  ws.on('error',()=>ws.close());
 });
 const heartbeat=setInterval(()=>{if(agent?.readyState===WebSocket.OPEN&&Date.now()-lastSeen>RELAY_HEARTBEAT_MS*3)agent.terminate();},RELAY_HEARTBEAT_MS);
 server.listen(port,host);
 const stop=()=>{clearInterval(heartbeat);for(const entry of pending.values()){clearTimeout(entry.timer);if(!entry.response.headersSent)errorResponse(entry.response,503,'Relay shutting down.');else entry.response.destroy();}pending.clear();agent?.close();sockets.close();server.close();};
 server.once('close',()=>{clearInterval(heartbeat);for(const entry of pending.values())clearTimeout(entry.timer);pending.clear();for(const client of sockets.clients)client.terminate();});
 process.once('SIGINT',stop);process.once('SIGTERM',stop);return server;
}
