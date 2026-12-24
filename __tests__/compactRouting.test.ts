import { assert, beforeEach, describe, expect, test, vi } from 'vitest';
import http from 'node:http';
import NodeWs from 'ws';
import {
  cleanupTransports,
  createPostTestCleanups,
  testFinishesCleanly,
  waitFor,
} from '../testUtil/fixtures/cleanup';
import {
  createLocalWebSocketClient,
  createWebSocketServer,
  onWsServerReady,
  payloadToTransportMessage,
} from '../testUtil';
import { WebSocketServerTransport } from '../transport/impls/ws/server';
import { WebSocketClientTransport } from '../transport/impls/ws/client';
import {
  CompactRoutingCapability,
  OpaqueTransportMessage,
  handshakeRequestMessage,
  handshakeResponseMessage,
} from '../transport/message';
import { NaiveJsonCodec } from '../codec';
import { generateId } from '../transport/id';
import { SessionState } from '../transport/sessionStateMachine/common';

type Frame = Record<string, unknown> & {
  payload: Record<string, unknown> | string;
};

function decode(data: unknown): Frame {
  return NaiveJsonCodec.fromBuffer(
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data as Buffer),
  ) as Frame;
}

function isHandshake(frame: Frame) {
  return (
    typeof frame.payload === 'object' &&
    (frame.payload.type === 'HANDSHAKE_REQ' ||
      frame.payload.type === 'HANDSHAKE_RESP')
  );
}

describe('compact routing (#281)', () => {
  let server: http.Server;
  let port: number;
  let wss: NodeWs.Server;

  const { addPostTestCleanup, postTestCleanup } = createPostTestCleanups();
  beforeEach(async () => {
    server = http.createServer();
    port = await onWsServerReady(server);
    wss = createWebSocketServer(server);

    return async () => {
      await postTestCleanup();
      wss.close();
      server.close();
    };
  });

  test('new client and new server negotiate and omit from/to', async () => {
    // record every frame in both directions
    const clientToServer: Array<Frame> = [];
    const serverToClient: Array<Frame> = [];
    wss.on('connection', (ws) => {
      ws.on('message', (data) => clientToServer.push(decode(data)));
    });

    const clientTransport = new WebSocketClientTransport(() => {
      const ws = createLocalWebSocketClient(port);
      (ws as NodeWs).on('message', (data) => serverToClient.push(decode(data)));

      return Promise.resolve(ws);
    }, 'client');
    const serverTransport = new WebSocketServerTransport(wss, 'SERVER');
    addPostTestCleanup(async () => {
      await cleanupTransports([clientTransport, serverTransport]);
    });

    const serverOnMessage = vi.fn<(msg: OpaqueTransportMessage) => void>();
    const clientOnMessage = vi.fn<(msg: OpaqueTransportMessage) => void>();
    serverTransport.addEventListener('message', serverOnMessage);
    clientTransport.addEventListener('message', clientOnMessage);

    clientTransport.connect(serverTransport.clientId);
    // session objects are replaced on every state transition, so re-read them
    await waitFor(() => {
      expect(clientTransport.sessions.get('SERVER')?.state).toBe(
        SessionState.Connected,
      );
      expect(serverTransport.sessions.get('client')?.state).toBe(
        SessionState.Connected,
      );
    });
    const clientSession = clientTransport.sessions.get('SERVER');
    const serverSession = serverTransport.sessions.get('client');
    assert(clientSession && serverSession);
    expect(clientSession.compactRouting).toBe(true);
    expect(serverSession.compactRouting).toBe(true);

    clientTransport.getSessionBoundSendFn(
      'SERVER',
      clientSession.id,
    )(payloadToTransportMessage({ hello: 'server' }));
    serverTransport.getSessionBoundSendFn(
      'client',
      serverSession.id,
    )(payloadToTransportMessage({ hello: 'client' }));

    await waitFor(() => expect(serverOnMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(clientOnMessage).toHaveBeenCalledTimes(1));

    // the transport still hands consumers fully routed messages
    expect(serverOnMessage.mock.calls[0][0]).toMatchObject({
      from: 'client',
      to: 'SERVER',
      payload: { hello: 'server' },
    });
    expect(clientOnMessage.mock.calls[0][0]).toMatchObject({
      from: 'SERVER',
      to: 'client',
      payload: { hello: 'client' },
    });

    // handshakes are routed and carry the capability
    const [req, ...clientFrames] = clientToServer;
    const [resp, ...serverFrames] = serverToClient;
    expect(req).toMatchObject({
      from: 'client',
      to: 'SERVER',
      payload: { capabilities: [CompactRoutingCapability] },
    });
    expect(resp).toMatchObject({
      from: 'SERVER',
      to: 'client',
      payload: { status: { capabilities: [CompactRoutingCapability] } },
    });

    // everything after the handshake omits routing, in both directions
    expect(clientFrames.length).toBeGreaterThan(0);
    expect(serverFrames.length).toBeGreaterThan(0);
    for (const frame of [...clientFrames, ...serverFrames]) {
      expect(frame).not.toHaveProperty('from');
      expect(frame).not.toHaveProperty('to');
    }

    await testFinishesCleanly({
      clientTransports: [clientTransport],
      serverTransport,
    });
  });

  test('new server keeps routing for a client that does not advertise it', async () => {
    const serverTransport = new WebSocketServerTransport(wss, 'SERVER');
    const serverOnMessage = vi.fn<(msg: OpaqueTransportMessage) => void>();
    serverTransport.addEventListener('message', serverOnMessage);
    addPostTestCleanup(async () => {
      await cleanupTransports([serverTransport]);
    });

    // an older client: no capabilities in its handshake
    const ws = createLocalWebSocketClient(port) as NodeWs;
    const frames: Array<Frame> = [];
    ws.on('message', (data) => frames.push(decode(data)));
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.send(
      NaiveJsonCodec.toBuffer(
        handshakeRequestMessage({
          from: 'client',
          to: 'SERVER',
          sessionId: 'session-legacy',
          expectedSessionState: { nextExpectedSeq: 0, nextSentSeq: 0 },
          capabilities: [],
        }),
      ),
    );

    await waitFor(() => expect(frames).toHaveLength(1));
    const [resp] = frames;
    expect(resp.payload).toMatchObject({ status: { ok: true } });
    expect((resp.payload as { status: object }).status).not.toHaveProperty(
      'capabilities',
    );

    const serverSession = serverTransport.sessions.get('client');
    assert(serverSession);
    expect(serverSession.compactRouting).toBe(false);

    // the old client sends fully routed messages, which are still accepted
    ws.send(
      NaiveJsonCodec.toBuffer({
        id: generateId(),
        from: 'client',
        to: 'SERVER',
        seq: 0,
        ack: 0,
        ...payloadToTransportMessage({ hello: 'server' }),
      } satisfies OpaqueTransportMessage),
    );
    await waitFor(() => expect(serverOnMessage).toHaveBeenCalledTimes(1));

    // and the server keeps routing what it sends back
    serverTransport.getSessionBoundSendFn(
      'client',
      serverSession.id,
    )(payloadToTransportMessage({ hello: 'client' }));
    await waitFor(() => expect(frames.some((f) => !isHandshake(f))).toBe(true));
    for (const frame of frames.slice(1)) {
      expect(frame).toMatchObject({ from: 'SERVER', to: 'client' });
    }

    ws.close();
  });

  test('new client keeps routing for a server that does not echo it', async () => {
    // an older server: accepts the handshake but ignores the capability
    const frames: Array<Frame> = [];
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const frame = decode(data);
        frames.push(frame);
        if (!isHandshake(frame)) return;

        const payload = frame.payload as { sessionId: string };
        ws.send(
          NaiveJsonCodec.toBuffer(
            handshakeResponseMessage({
              from: 'SERVER',
              to: 'client',
              status: { ok: true, sessionId: payload.sessionId },
            }),
          ),
        );
      });
    });

    const clientTransport = new WebSocketClientTransport(
      () => Promise.resolve(createLocalWebSocketClient(port)),
      'client',
    );
    addPostTestCleanup(async () => {
      await cleanupTransports([clientTransport]);
    });

    clientTransport.connect('SERVER');
    const clientSession = clientTransport.sessions.get('SERVER');
    assert(clientSession);
    // queued before the handshake completes, so it's replayed on connect
    clientTransport.getSessionBoundSendFn(
      'SERVER',
      clientSession.id,
    )(payloadToTransportMessage({ hello: 'before handshake' }));

    await waitFor(() => expect(frames).toHaveLength(2));
    const connectedSession = clientTransport.sessions.get('SERVER');
    assert(connectedSession);
    expect(connectedSession.compactRouting).toBe(false);

    connectedSession.send(payloadToTransportMessage({ hello: 'after' }));
    await waitFor(() => expect(frames).toHaveLength(3));

    for (const frame of frames.slice(1)) {
      expect(frame).toMatchObject({ from: 'client', to: 'SERVER' });
    }
  });
});
