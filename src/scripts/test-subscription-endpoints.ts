/**
 * In-Process Verification Test: Express Route Dispatcher for Subscription Plans & Stripe Sync
 * Dispatches requests through createApp() in-process to verify that routes match and don't 404.
 */
import { createApp } from '../app.js';
import { EventEmitter } from 'events';

class MockResponse extends EventEmitter {
  public statusCode = 200;
  public headers: Record<string, string> = {};
  public body: any = null;
  private _chunks: Buffer[] = [];

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, val: string) {
    this.headers[name.toLowerCase()] = val;
    return this;
  }

  getHeader(name: string) {
    return this.headers[name.toLowerCase()];
  }

  json(data: any) {
    this.body = data;
    this.emit('finish');
    return this;
  }

  send(data: any) {
    this.body = data;
    this.emit('finish');
    return this;
  }

  end(data?: any) {
    if (data) this.body = data;
    this.emit('finish');
    return this;
  }
}

function dispatchRequest(app: any, method: string, url: string, body?: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const res = new MockResponse();

    const req: any = new EventEmitter();
    req.method = method;
    req.url = url;
    req.originalUrl = url;
    req.headers = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    req.get = (name: string) => req.headers[name.toLowerCase()];
    req.header = (name: string) => req.headers[name.toLowerCase()];
    req.body = body || {};
    req.query = {};
    req.params = {};
    req.cookies = {};

    res.on('finish', () => {
      resolve({ status: res.statusCode, body: res.body });
    });

    app.handle(req, res, (err: any) => {
      if (err) {
        resolve({ status: err.statusCode || 500, body: { error: err.message } });
      } else {
        resolve({ status: 404, body: { error: 'Not matched by router' } });
      }
    });
  });
}

async function run() {
  console.log('\n============================================================');
  console.log('🚀 IN-PROCESS ROUTE MATCHING TEST FOR SUBSCRIPTION PLANS');
  console.log('============================================================\n');

  const app = createApp();

  const endpointsToTest = [
    { method: 'POST', path: '/api/subscription-plans/admin/sync-stripe', body: {} },
    { method: 'POST', path: '/api/v1/subscription-plans/admin/sync-stripe', body: {} },
    { method: 'POST', path: '/api/subscription-plans/sync-stripe', body: {} },
    { method: 'GET', path: '/api/subscription-plans', body: null },
    { method: 'GET', path: '/api/v1/subscription-plans', body: null },
    { method: 'GET', path: '/api/subscription-plans/admin', body: null },
    { method: 'GET', path: '/api/v1/subscription-plans/admin', body: null },
    { method: 'GET', path: '/api/admin/subscription-plans', body: null },
    { method: 'POST', path: '/api/subscription-plans/checkout', body: { planCodeOrId: 'PRO' } },
  ];

  let passed = 0;
  for (const ep of endpointsToTest) {
    process.stdout.write(`Testing [${ep.method}] ${ep.path}... `);
    const res = await dispatchRequest(app, ep.method, ep.path, ep.body);
    if (res.status === 404) {
      console.log(`❌ 404 NOT FOUND!`);
      console.error('Response:', res.body);
      process.exit(1);
    } else {
      console.log(`✅ Status: ${res.status} (success=${res.body?.success})`);
      passed++;
    }
  }

  console.log(`\n🎉 ALL ${passed}/${endpointsToTest.length} ROUTE ENDPOINTS RESOLVED AND HANDLED SUCCESSFULLY WITHOUT 404!\n`);
}

run().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
