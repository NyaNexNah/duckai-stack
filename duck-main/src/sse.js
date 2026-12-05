'use strict';

function createSseParser(onEvent) {
  let buffer = '';
  let eventName = 'message';
  let data = [];

  const flush = () => {
    if (data.length === 0) return;
    const payload = data.join('\n');
    const name = eventName;
    eventName = 'message';
    data = [];
    onEvent(name, payload);
  };

  const line = (raw) => {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text === '') return flush();
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') data.push(value);
  };

  return {
    push(chunk) {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const raw = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        line(raw);
        index = buffer.indexOf('\n');
      }
    },
    end() {
      if (buffer !== '') {
        line(buffer);
        buffer = '';
      }
      flush();
    },
  };
}

async function* iterateBody(body) {
  if (!body) return;
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        yield decoder.decode(value, { stream: true });
      }
      const tail = decoder.decode();
      if (tail) yield tail;
    } finally {
      reader.releaseLock();
    }
    return;
  }
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    yield typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
  }
}

async function collectSse(response, handlers = {}) {
  const result = {
    text: '',
    reasoning: '',
    title: null,
    model: null,
    id: null,
    events: [],
    images: [],
    sources: [],
    toolCalls: [],
    done: false,
  };

  const handle = (eventName, payload) => {
    if (payload === '[DONE]') {
      result.done = true;
      return;
    }
    if (payload === '[PING]' || payload.startsWith('[PING]')) return;
    const title = payload.match(/\[CHAT_TITLE:(.*)\]/);
    if (title) {
      result.title = title[1];
      return;
    }
    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      if (handlers.onRaw) handlers.onRaw(payload, eventName);
      return;
    }
    if (eventName === 'error') {
      const error = new Error(typeof event === 'string' ? event : JSON.stringify(event));
      error.event = event;
      error.payload = payload;
      throw error;
    }
    result.events.push(event);
    if (handlers.onEvent) handlers.onEvent(event);
    if (event.id && !result.id) result.id = event.id;
    if (event.model) result.model = event.model;
    if (event.role === 'assistant' && typeof event.message === 'string') {
      result.text += event.message;
      if (handlers.onText) handlers.onText(event.message, event);
    } else if (event.role === 'reasoning' && typeof event.message === 'string') {
      result.reasoning += event.message;
      if (handlers.onReasoning) handlers.onReasoning(event.message, event);
    }
    if (event.role === 'source' && event.data) result.sources.push(event.data);
    if (event.role === 'tool-invocation' && event.data) result.toolCalls.push(event.data);
    const b64Images = [];
    const walk = (value) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) return value.forEach(walk);
      for (const [k, v] of Object.entries(value)) {
        if ((k === 'b64Image' || k === 'b64_image') && typeof v === 'string') b64Images.push(v);
        else walk(v);
      }
    };
    if (event.role === 'generated-image' || event.role === 'ui-component' || event.role === 'partial-image') {
      walk(event);
    }
    for (const b64Image of b64Images) result.images.push({ event, b64Image });
  };

  const parser = createSseParser(handle);
  for await (const chunk of iterateBody(response.body)) {
    parser.push(chunk);
    if (handlers.onChunk) handlers.onChunk(chunk);
  }
  parser.end();
  return result;
}

module.exports = { createSseParser, collectSse, iterateBody };
