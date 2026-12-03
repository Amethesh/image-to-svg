/* Web Worker wrapper around the tracing engine (keeps the UI responsive). */
importScripts('tracer.js');

const engine = new self.VectorEngine();

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'load') {
    engine.load(m.width, m.height, new Uint8ClampedArray(m.buffer));
    return;
  }
  if (m.type === 'process') {
    try {
      const result = engine.process(m.opts, m.mapping, m.quantId, (stage, pct) => {
        self.postMessage({ type: 'progress', jobId: m.jobId, stage, pct });
      });
      self.postMessage({ type: 'result', jobId: m.jobId, result });
    } catch (err) {
      self.postMessage({ type: 'error', jobId: m.jobId, message: String((err && err.message) || err) });
    }
  }
};
