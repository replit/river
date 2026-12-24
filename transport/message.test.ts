import { TransportMessage } from '.';
import {
  CompactRoutingCapability,
  ControlFlags,
  ControlMessageHandshakeRequestSchema,
  ControlMessageHandshakeResponseSchema,
  ControlMessageHandshakeResponseSchemaWithCodes,
  handshakeRequestMessage,
  handshakeResponseMessage,
  isAck,
  isStreamClose,
  isStreamOpen,
} from './message';
import { describe, test, expect } from 'vitest';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

const msg = (
  to: string,
  from: string,
  streamId: string,
  payload: unknown,
  serviceName: string,
  procedureName: string,
): TransportMessage => ({
  id: 'abc',
  to,
  from,
  streamId,
  payload,
  serviceName,
  procedureName,
  controlFlags: 0,
  seq: 0,
  ack: 0,
});

describe('message helpers', () => {
  test('ack', () => {
    const m = msg('a', 'b', 'stream', { test: 1 }, 'svc', 'proc');
    m.controlFlags |= ControlFlags.AckBit;

    expect(isAck(m.controlFlags)).toBe(true);
    expect(isStreamOpen(m.controlFlags)).toBe(false);
    expect(isStreamClose(m.controlFlags)).toBe(false);
  });

  test('streamOpen', () => {
    const m = msg('a', 'b', 'stream', { test: 1 }, 'svc', 'proc');
    m.controlFlags |= ControlFlags.StreamOpenBit;

    expect(isAck(m.controlFlags)).toBe(false);
    expect(isStreamOpen(m.controlFlags)).toBe(true);
    expect(isStreamClose(m.controlFlags)).toBe(false);
  });

  test('streamClose', () => {
    const m = msg('a', 'b', 'stream', { test: 1 }, 'svc', 'proc');
    m.controlFlags |= ControlFlags.StreamClosedBit;

    expect(isAck(m.controlFlags)).toBe(false);
    expect(isStreamOpen(m.controlFlags)).toBe(false);
    expect(isStreamClose(m.controlFlags)).toBe(true);
  });

  test('handshakeRequestMessage', () => {
    const m = handshakeRequestMessage({
      from: 'a',
      to: 'b',
      expectedSessionState: {
        nextExpectedSeq: 0,
        nextSentSeq: 0,
      },
      sessionId: 'sess',
    });

    expect(m).toMatchObject({
      from: 'a',
      to: 'b',
      payload: {
        sessionId: 'sess',
        capabilities: [CompactRoutingCapability],
      },
    });
    expect(Value.Check(ControlMessageHandshakeRequestSchema, m.payload)).toBe(
      true,
    );
  });

  test('handshake schemas tolerate missing and unknown capabilities', () => {
    const base = {
      type: 'HANDSHAKE_REQ',
      protocolVersion: 'v2.0',
      sessionId: 'sess',
      expectedSessionState: { nextExpectedSeq: 0, nextSentSeq: 0 },
    };
    expect(Value.Check(ControlMessageHandshakeRequestSchema, base)).toBe(true);
    expect(
      Value.Check(ControlMessageHandshakeRequestSchema, {
        ...base,
        capabilities: ['somethingFromTheFuture'],
      }),
    ).toBe(true);
    expect(
      Value.Check(ControlMessageHandshakeResponseSchema, {
        type: 'HANDSHAKE_RESP',
        status: { ok: true, sessionId: 'sess' },
      }),
    ).toBe(true);
  });

  test('handshakeResponseMessage', () => {
    const mSuccess = handshakeResponseMessage({
      from: 'a',
      to: 'b',
      status: {
        ok: true,
        sessionId: 'sess',
      },
    });
    const mFail = handshakeResponseMessage({
      from: 'a',
      to: 'b',
      status: {
        ok: false,
        reason: 'bad',
        code: 'SESSION_STATE_MISMATCH',
      },
    });

    expect(mSuccess.from).toBe('a');
    expect(mSuccess.to).toBe('b');
    expect(mSuccess.payload.status.ok).toBe(true);

    expect(mFail.from).toBe('a');
    expect(mFail.to).toBe('b');
    expect(mFail.payload.status.ok).toBe(false);
  });

  test('handshake response schema with custom error codes', () => {
    const extended = ControlMessageHandshakeResponseSchemaWithCodes(
      Type.Union([
        Type.Literal('REPL_NOT_FOUND'),
        Type.Literal('TOKEN_EXPIRED'),
      ]),
    );
    const rejection = {
      type: 'HANDSHAKE_RESP',
      status: {
        ok: false,
        reason: 'rejected by handshake handler',
        code: 'REPL_NOT_FOUND',
      },
    };
    const protocolFailure = {
      type: 'HANDSHAKE_RESP',
      status: {
        ok: false,
        reason: 'bad',
        code: 'SESSION_STATE_MISMATCH',
      },
    };
    const unknownCode = {
      type: 'HANDSHAKE_RESP',
      status: {
        ok: false,
        reason: 'bad',
        code: 'NOT_A_REGISTERED_CODE',
      },
    };

    expect(Value.Check(extended, rejection)).toBe(true);
    expect(Value.Check(extended, protocolFailure)).toBe(true);
    expect(Value.Check(extended, unknownCode)).toBe(false);

    // the base schema only knows the protocol-level codes
    expect(Value.Check(ControlMessageHandshakeResponseSchema, rejection)).toBe(
      false,
    );
    expect(
      Value.Check(ControlMessageHandshakeResponseSchema, protocolFailure),
    ).toBe(true);
  });

  test('default message has no control flags set', () => {
    const m = msg('a', 'b', 'stream', { test: 1 }, 'svc', 'proc');

    expect(isAck(m.controlFlags)).toBe(false);
    expect(isStreamOpen(m.controlFlags)).toBe(false);
    expect(isStreamClose(m.controlFlags)).toBe(false);
  });

  test('combining control flags works', () => {
    const m = msg('a', 'b', 'stream', { test: 1 }, 'svc', 'proc');
    m.controlFlags |= ControlFlags.StreamOpenBit;

    expect(isStreamOpen(m.controlFlags)).toBe(true);
    expect(isStreamClose(m.controlFlags)).toBe(false);

    m.controlFlags |= ControlFlags.StreamClosedBit;
    expect(isStreamOpen(m.controlFlags)).toBe(true);
    expect(isStreamClose(m.controlFlags)).toBe(true);
  });
});
