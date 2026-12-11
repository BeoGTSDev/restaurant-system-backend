// Never read the checkout's .env, even when a suite imports src/server.js.
jest.mock('dotenv', () => ({ config: jest.fn(() => ({ parsed: {} })) }));
if (process.env.NODE_ENV !== 'test' || !process.env.DB_NAME?.startsWith('mls_qa_001_') || process.env.DB_HOST !== '127.0.0.1') {
  throw new Error('Run through tests/qa/run-isolated.cjs');
}
