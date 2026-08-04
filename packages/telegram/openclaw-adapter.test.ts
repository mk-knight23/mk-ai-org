import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL_GATEWAY_KEY_ENV,
  MODEL_GATEWAY_URL_ENV,
  OPENCLAW_INTEGRATION_STATUS,
  OPENCLAW_TOKEN_ENV,
  SAFE_TOOL_ALLOWLIST,
  WORKSPACE_ENV,
  assertToolAllowed,
  createFakeOpenClawClient,
  createHttpOpenClawClient,
  describeOpenClawReadiness,
  isToolAllowed,
} from './openclaw-adapter.ts';

const GATEWAY_TOKEN = ['fake-gateway', '-token-value'].join('');

test('the integration is explicitly marked unverified', () => {
  assert.equal(OPENCLAW_INTEGRATION_STATUS, 'interface-only-unverified');
});

test('readiness is never ready and reports variable NAMES only', () => {
  const readiness = describeOpenClawReadiness({});
  assert.equal(readiness.ready, false, 'OpenClaw must never report itself ready from this build');
  assert.deepEqual(readiness.missing, [
    OPENCLAW_TOKEN_ENV,
    MODEL_GATEWAY_URL_ENV,
    MODEL_GATEWAY_KEY_ENV,
    WORKSPACE_ENV,
  ]);
  assert.match(readiness.note, /never been reached/);

  // Even fully configured, readiness stays false: configuration is not proof.
  const configured = describeOpenClawReadiness({
    [OPENCLAW_TOKEN_ENV]: GATEWAY_TOKEN,
    [MODEL_GATEWAY_URL_ENV]: 'http://127.0.0.1:4000',
    [MODEL_GATEWAY_KEY_ENV]: 'vkey',
    [WORKSPACE_ENV]: '/tmp/workspace',
  });
  assert.equal(configured.ready, false);
  assert.deepEqual(configured.missing, []);
});

test('the safe-tool allowlist excludes every execution primitive', () => {
  for (const dangerous of [
    'shell',
    'bash',
    'sh',
    'exec',
    'spawn',
    'run_command',
    'rm',
    'delete_file',
    'read_env',
    'network_post',
  ]) {
    assert.equal(isToolAllowed(dangerous), false, `allowlisted: ${dangerous}`);
    assert.throws(() => assertToolAllowed(dangerous), /tool_not_allowlisted/);
  }
  for (const safe of SAFE_TOOL_ALLOWLIST) {
    assert.equal(isToolAllowed(safe), true, safe);
  }
});

test('the fake client satisfies the whole interface', async () => {
  const client = createFakeOpenClawClient({ respond: (goal) => `echo:${goal}` });

  const health = await client.health();
  assert.equal(health.reachable, true);

  const session = await client.createSession({
    task_id: 'task-0001',
    model_alias: 'mk-code',
    workspace: '/tmp/ws',
    tools: ['read_file', 'search_text'],
  });
  assert.match(session.id, /^fake-session-/);
  assert.equal(session.model_alias, 'mk-code');

  const reply = await client.sendPrompt({
    session_id: session.id,
    goal: 'summarize the repo',
    max_iterations: 4,
  });
  assert.equal(reply.output, 'echo:summarize the repo');
  assert.equal(reply.session_id, session.id);

  assert.deepEqual(await client.listTools(), SAFE_TOOL_ALLOWLIST);

  await client.closeSession(session.id);
  await assert.rejects(
    () => client.sendPrompt({ session_id: session.id, goal: 'again', max_iterations: 1 }),
    /session_not_found/,
  );
});

test('the fake client refuses a session that asks for a denied tool', async () => {
  const client = createFakeOpenClawClient();
  await assert.rejects(
    () =>
      client.createSession({
        task_id: 'task-0002',
        model_alias: 'mk-code',
        workspace: '/tmp/ws',
        tools: ['read_file', 'shell'],
      }),
    /tool_not_allowlisted: shell/,
  );
});

test('an unreachable fake reports it and refuses sessions', async () => {
  const client = createFakeOpenClawClient({ reachable: false });
  const health = await client.health();
  assert.equal(health.reachable, false);
  assert.equal(health.version, null);
  await assert.rejects(
    () =>
      client.createSession({
        task_id: 'task-0003',
        model_alias: 'mk-fast',
        workspace: '/tmp/ws',
        tools: [],
      }),
    /openclaw_unreachable/,
  );
});

test('the HTTP client refuses to be constructed without configuration', () => {
  assert.throws(
    () =>
      createHttpOpenClawClient({
        gatewayBaseUrl: 'http://127.0.0.1:8080',
        gatewayToken: '  ',
        modelGatewayBaseUrl: 'http://127.0.0.1:4000',
      }),
    new RegExp(OPENCLAW_TOKEN_ENV),
  );
  assert.throws(() =>
    createHttpOpenClawClient({
      gatewayBaseUrl: 'not-a-url',
      gatewayToken: GATEWAY_TOKEN,
      modelGatewayBaseUrl: 'http://127.0.0.1:4000',
    }),
  );
  assert.throws(
    () =>
      createHttpOpenClawClient({
        gatewayBaseUrl: 'http://127.0.0.1:8080',
        gatewayToken: GATEWAY_TOKEN,
        modelGatewayBaseUrl: 'nope',
      }),
    new RegExp(MODEL_GATEWAY_URL_ENV),
  );
});

test('the HTTP client points sessions at the model gateway and enforces the allowlist', async () => {
  const calls: { readonly url: string; readonly body: unknown }[] = [];
  const client = createHttpOpenClawClient({
    gatewayBaseUrl: 'http://127.0.0.1:8080',
    gatewayToken: GATEWAY_TOKEN,
    modelGatewayBaseUrl: 'http://127.0.0.1:4000',
    fetchImpl: async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({
          id: 's1',
          workspace: '/tmp/ws',
          model_alias: 'mk-code',
          created_at: '1970-01-01T00:00:00.000Z',
        }),
        { status: 200 },
      );
    },
  });

  await client.createSession({
    task_id: 'task-0004',
    model_alias: 'mk-code',
    workspace: '/tmp/ws',
    tools: ['read_file'],
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.url, 'http://127.0.0.1:8080/sessions');
  const body = call.body as Record<string, unknown>;
  assert.equal(body.model_gateway_base_url, 'http://127.0.0.1:4000');
  assert.equal(body.model_alias, 'mk-code', 'an alias is sent, never a raw model id');

  await assert.rejects(
    () =>
      client.createSession({
        task_id: 'task-0005',
        model_alias: 'mk-code',
        workspace: '/tmp/ws',
        tools: ['exec'],
      }),
    /tool_not_allowlisted/,
  );
  assert.equal(calls.length, 1, 'the denied tool request must never reach the network');
});

test('an HTTP error surfaces as a typed failure', async () => {
  const client = createHttpOpenClawClient({
    gatewayBaseUrl: 'http://127.0.0.1:8080',
    gatewayToken: GATEWAY_TOKEN,
    modelGatewayBaseUrl: 'http://127.0.0.1:4000',
    fetchImpl: async () => new Response('nope', { status: 503 }),
  });
  await assert.rejects(() => client.health(), /openclaw_http_503/);
});
