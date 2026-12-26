export interface RelayRequest { type:'request'; id:string; method:string; path:string; headers:Record<string,string> }
export interface RelayResponseStart { type:'response-start'; id:string; status:number; headers:Record<string,string> }
export interface RelayResponseChunk { type:'response-chunk'; id:string }
export interface RelayResponseEnd { type:'response-end'; id:string }
export interface RelayCancel { type:'cancel'; id:string }
export interface RelayError { type:'error'; id:string; message:string }
export type RelayMessage=RelayRequest|RelayResponseStart|RelayResponseChunk|RelayResponseEnd|RelayCancel|RelayError;
export const MAX_RELAY_BODY_BYTES=25*1024*1024;
export const RELAY_HEARTBEAT_MS=20_000;
export function safeHeaders(input:Record<string,string|string[]|undefined>):Record<string,string>{
 const blocked=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade','host','content-length','content-encoding']);
 const output:Record<string,string>={};
 for(const [key,value] of Object.entries(input)){if(value===undefined||blocked.has(key.toLowerCase()))continue;output[key]=Array.isArray(value)?value.join(', '):value;}
 return output;
}
// Binary envelope: 4-byte metadata length, compact JSON metadata, then unmodified body bytes.
export function encodeRelayFrame(message:RelayMessage,body?:Buffer):Buffer{
 const metadata=Buffer.from(JSON.stringify({v:1,...message}));
 if(metadata.length>65536)throw new Error('Relay metadata exceeds 64 KiB.');
 const prefix=Buffer.allocUnsafe(4);prefix.writeUInt32BE(metadata.length,0);
 return body?.length?Buffer.concat([prefix,metadata,body],4+metadata.length+body.length):Buffer.concat([prefix,metadata],4+metadata.length);
}
export function decodeRelayFrame(raw:Buffer|ArrayBuffer|Buffer[]):{message:RelayMessage;body:Buffer}{
 const data=Buffer.isBuffer(raw)?raw:Buffer.from(raw as any);
 if(data.length<4)throw new Error('Relay frame is truncated.');
 const metadataLength=data.readUInt32BE(0);
 if(metadataLength<2||metadataLength>65536||4+metadataLength>data.length)throw new Error('Relay frame metadata length is invalid.');
 const envelope=JSON.parse(data.subarray(4,4+metadataLength).toString()) as {v?:number}&RelayMessage;
 if(envelope.v!==1||!['request','response-start','response-chunk','response-end','cancel','error'].includes(envelope.type)||typeof envelope.id!=='string')throw new Error('Relay frame metadata is invalid.');
 const {v:_,...message}=envelope;
 return {message:message as RelayMessage,body:data.subarray(4+metadataLength)};
}
