export interface AgentDisplayEvent {
  kind: 'text' | 'reasoning' | 'tool' | 'status';
  text: string;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function eventText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['text', 'content', 'message', 'output', 'delta']) {
    const candidate = record[key];
    if (typeof candidate === 'string') return candidate;
    if (Array.isArray(candidate)) {
      const joined = candidate.map(eventText).filter(Boolean).join('');
      if (joined) return joined;
    }
  }
  return '';
}

function decodeJsonEvent(value: unknown): AgentDisplayEvent[] {
  if (!value || typeof value !== 'object') return [];
  const event = value as Record<string, unknown>;
  const eventType = stringValue(event.type).toLowerCase();
  const item = (event.item && typeof event.item === 'object' ? event.item : {}) as Record<string, unknown>;
  const part = (event.part && typeof event.part === 'object' ? event.part : {}) as Record<string, unknown>;
  const itemType = stringValue(item.type).toLowerCase();
  const partType = stringValue(part.type).toLowerCase();
  const type = eventType || itemType || partType;
  const payload = event.part ?? event.item ?? event;
  const text = eventText(payload) || eventText(event);

  if (type.includes('reasoning') || itemType === 'reasoning' || partType === 'reasoning') {
    return text ? [{ kind: 'reasoning', text }] : [];
  }
  if (type.includes('tool') || type.includes('command_execution') || itemType.includes('tool') || itemType.includes('command_execution')) {
    const toolName = stringValue(part.tool) || stringValue(item.name) || stringValue(item.command) || stringValue(part.name);
    const detail = text || stringValue(part.state) || stringValue(item.status);
    return [{ kind: 'tool', text: [toolName, detail].filter(Boolean).join(' — ') || 'Tool activity' }];
  }
  if (type === 'text' || type === 'agent_message' || itemType === 'agent_message' || partType === 'text') {
    return text ? [{ kind: 'text', text }] : [];
  }
  if (type.includes('step_start') || type.includes('step_finish') || type.includes('turn_started') || type.includes('turn_completed')) {
    return [{ kind: 'status', text: type.replace(/_/g, ' ') }];
  }
  if (event.error && typeof event.error === 'object') {
    const message = eventText(event.error);
    return message ? [{ kind: 'status', text: `Error: ${message}` }] : [];
  }
  return [];
}

export function decodeAgentOutput(provider: string, raw: string): {
  text: AgentDisplayEvent[];
  reasoning: AgentDisplayEvent[];
  tools: AgentDisplayEvent[];
  parsedJson: boolean;
} {
  const text: AgentDisplayEvent[] = [];
  const reasoning: AgentDisplayEvent[] = [];
  const tools: AgentDisplayEvent[] = [];
  let parsedJson = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let events: AgentDisplayEvent[] = [];
    try {
      events = decodeJsonEvent(JSON.parse(trimmed));
      parsedJson = parsedJson || events.length > 0;
    } catch {
      // Plain-text provider output is intentionally retained below.
    }
    for (const event of events) {
      if (event.kind === 'reasoning') reasoning.push(event);
      else if (event.kind === 'tool') tools.push(event);
      else if (event.kind === 'text' || event.kind === 'status') text.push(event);
    }
  }

  if (!parsedJson) {
    const fallback = raw.trim();
    if (fallback) text.push({ kind: 'text', text: fallback });
  } else if (!text.length && !reasoning.length && !tools.length && raw.trim()) {
    text.push({ kind: 'text', text: raw.trim() });
  }

  return {
    text: compactEvents(text),
    reasoning: compactEvents(reasoning),
    tools: compactEvents(tools),
    parsedJson,
  };
}

function compactEvents(events: AgentDisplayEvent[]): AgentDisplayEvent[] {
  const compacted: AgentDisplayEvent[] = [];
  for (const event of events) {
    const previous = compacted[compacted.length - 1];
    if (previous && previous.kind === event.kind && event.kind === 'text') previous.text += event.text;
    else compacted.push({ ...event });
  }
  return compacted;
}

export function hasReasoningEvents(raw: string): boolean {
  return decodeAgentOutput('opencode', raw).reasoning.length > 0;
}
