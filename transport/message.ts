import {
  Type,
  type TLiteral,
  type TSchema,
  type TUnion,
  type Static,
} from 'typebox';
import { PropagationContext } from '../tracing';
import { generateId } from './id';
// type-only: a value import closes a transport <-> router require cycle
import type { ErrResult } from '../router';
import type { ErrorPayload } from '../router/result';

/**
 * Control flags for transport messages.
 */
export const enum ControlFlags {
  /**
   * Used in heartbeat messages.
   */
  AckBit = 0b00001,
  /**
   * Used in stream open requests.
   */
  StreamOpenBit = 0b00010,
  /**
   * Used when a stream is cancelled due errors or to explicit cancellation
   */
  StreamCancelBit = 0b00100,
  /**
   * Used when writer closes the stream.
   */
  StreamClosedBit = 0b01000,
}

/**
 * Generic Typebox schema for a transport message.
 * @template T The type of the payload.
 * @param {T} t The payload schema.
 * @returns The transport message schema.
 */
export const TransportMessageSchema = <T extends TSchema>(t: T) =>
  Type.Object({
    id: Type.String(),
    // `from` and `to` may be omitted on the wire once both peers have
    // negotiated the {@link CompactRoutingCapability} during the handshake,
    // in which case the receiver fills them in from the session.
    from: Type.Optional(Type.String()),
    to: Type.Optional(Type.String()),
    seq: Type.Integer(),
    ack: Type.Integer(),
    serviceName: Type.Optional(Type.String()),
    procedureName: Type.Optional(Type.String()),
    streamId: Type.String(),
    controlFlags: Type.Integer(),
    tracing: Type.Optional(
      Type.Object({
        traceparent: Type.String(),
        tracestate: Type.String(),
      }),
    ),
    payload: t,
  });

/**
 * Defines the schema for a transport acknowledgement message. This is never constructed manually
 * and is only used internally by the library for tracking inflight messages.
 * @returns The transport message schema.
 */
export const ControlMessageAckSchema = Type.Object({
  type: Type.Literal('ACK'),
});

/**
 * Defines the schema for a transport close message. This is never constructed manually and is only
 * used internally by the library for closing and cleaning up streams.
 */
export const ControlMessageCloseSchema = Type.Object({
  type: Type.Literal('CLOSE'),
});

export type ProtocolVersion = 'v1.1' | 'v2.0';
export const currentProtocolVersion = 'v2.0' satisfies ProtocolVersion;
export const acceptedProtocolVersions = ['v1.1', currentProtocolVersion];
export function isAcceptedProtocolVersion(
  version: string,
): version is ProtocolVersion {
  return acceptedProtocolVersions.includes(version);
}

/**
 * Handshake capability: the peer may omit `from` and `to` on non-handshake
 * messages, since the handshake already established both ends of the session.
 * Advertised by the client in its handshake request and echoed by the server
 * in its handshake response when it agrees. Peers that don't know about it
 * ignore it and keep sending (and receiving) fully routed messages.
 */
export const CompactRoutingCapability = 'compactRouting';

/**
 * Optional capabilities negotiated during the handshake. Unknown entries are
 * ignored so new capabilities can be added without a protocol version bump.
 */
const HandshakeCapabilitiesSchema = Type.Optional(Type.Array(Type.String()));

export const ControlMessageHandshakeRequestSchema = Type.Object({
  type: Type.Literal('HANDSHAKE_REQ'),
  protocolVersion: Type.String(),
  sessionId: Type.String(),
  /**
   * Specifies what the server's expected session state (from the pov of the client). This can be
   * used by the server to know whether this is a new or a reestablished connection, and whether it
   * is compatible with what it already has.
   */
  expectedSessionState: Type.Object({
    // what the client expects the server to send next
    nextExpectedSeq: Type.Integer(),
    nextSentSeq: Type.Integer(),
  }),

  metadata: Type.Optional(Type.Unknown()),
  capabilities: HandshakeCapabilitiesSchema,
});

export const HandshakeErrorRetriableResponseCodes = Type.Union([
  Type.Literal('SESSION_STATE_MISMATCH'),
]);

export const HandshakeErrorCustomHandlerFatalResponseCodes = Type.Union([
  // The custom validation handler rejected the handler because the client is unsupported.
  Type.Literal('REJECTED_UNSUPPORTED_CLIENT'),
  // The custom validation handler rejected the handshake.
  Type.Literal('REJECTED_BY_CUSTOM_HANDLER'),
]);

export const HandshakeErrorFatalResponseCodes = Type.Union([
  HandshakeErrorCustomHandlerFatalResponseCodes,
  // The ciient sent a handshake that doesn't comply with the extended handshake metadata.
  Type.Literal('MALFORMED_HANDSHAKE_META'),
  // The ciient sent a handshake that doesn't comply with ControlMessageHandshakeRequestSchema.
  Type.Literal('MALFORMED_HANDSHAKE'),
  // The client's protocol version does not match the server's.
  Type.Literal('PROTOCOL_VERSION_MISMATCH'),
]);

export const HandshakeErrorResponseCodes = Type.Union([
  HandshakeErrorRetriableResponseCodes,
  HandshakeErrorFatalResponseCodes,
]);

/**
 * A TypeBox union of literals declaring the custom handshake rejection codes.
 */
export type CustomHandshakeErrorCodeSchema = TUnion<Array<TLiteral<string>>>;

/**
 * The union of codes declared by a rejection code schema. Widened literal
 * schemas (`TLiteral<string>` rather than a specific literal) contribute no
 * codes.
 */
export type CustomHandshakeErrorCode<
  RejectionCodeSchema extends CustomHandshakeErrorCodeSchema,
> = string extends Static<RejectionCodeSchema>
  ? never
  : Static<RejectionCodeSchema>;

/**
 * The protocol-level handshake error codes River can emit without any custom
 * rejection codes.
 */
export type BuiltInHandshakeErrorCode = Static<
  typeof HandshakeErrorResponseCodes
>;

/**
 * The protocol-level handshake error codes plus any custom rejection codes
 * registered in the handshake options.
 */
export type HandshakeErrorCode<
  RejectionCodeSchema extends CustomHandshakeErrorCodeSchema,
> = BuiltInHandshakeErrorCode | CustomHandshakeErrorCode<RejectionCodeSchema>;

const handshakeResponseSchema = <Code extends TSchema>(code: Code) =>
  Type.Object({
    type: Type.Literal('HANDSHAKE_RESP'),
    status: Type.Union([
      Type.Object({
        ok: Type.Literal(true),
        sessionId: Type.String(),
        capabilities: HandshakeCapabilitiesSchema,
      }),
      Type.Object({
        ok: Type.Literal(false),
        reason: Type.String(),
        code,
      }),
    ]),
  });

export const ControlMessageHandshakeResponseSchema = handshakeResponseSchema(
  HandshakeErrorResponseCodes,
);

/**
 * A handshake response schema that additionally accepts custom
 * rejection codes. Both peers must be configured with the same codes: an
 * unconfigured peer rejects a custom code as a malformed response.
 */
export const ControlMessageHandshakeResponseSchemaWithCodes = <
  RejectionCodeSchema extends CustomHandshakeErrorCodeSchema,
>(
  rejectionCodeSchema: RejectionCodeSchema,
) =>
  handshakeResponseSchema(
    Type.Union([HandshakeErrorResponseCodes, rejectionCodeSchema]),
  );

/**
 * Reserved stream id for the follow-up handshake (re-handshake) control
 * messages, analogous to the reserved `heartbeat` stream id used for acks.
 * Messages on this stream are consumed by the transport itself and never
 * surface to the router.
 */
export const RehandshakeStreamId = 'rehandshake';

/**
 * Sent by the server over a live connection to ask the client to re-handshake,
 * i.e. re-construct its handshake metadata (e.g. fetch a fresh token).
 */
export const ControlMessageRehandshakeRequestSchema = Type.Object({
  type: Type.Literal('REHANDSHAKE_REQ'),
});

/**
 * Sent by the client in response to a {@link ControlMessageRehandshakeRequestSchema},
 * carrying freshly constructed handshake metadata for the server to re-validate.
 */
export const ControlMessageRehandshakeResponseSchema = Type.Object({
  type: Type.Literal('REHANDSHAKE_RESP'),
  metadata: Type.Optional(Type.Unknown()),
});

export const ControlMessagePayloadSchema = Type.Union([
  ControlMessageCloseSchema,
  ControlMessageAckSchema,
  ControlMessageHandshakeRequestSchema,
  ControlMessageHandshakeResponseSchema,
  ControlMessageRehandshakeRequestSchema,
  ControlMessageRehandshakeResponseSchema,
]);

/**
 * Defines the schema for an opaque transport message that is agnostic to any
 * procedure/service.
 * @returns The transport message schema.
 */
export const OpaqueTransportMessageSchema = TransportMessageSchema(
  Type.Unknown(),
);

/**
 * Represents a transport message. This is the same type as {@link TransportMessageSchema} but
 * we can't statically infer generics from generic Typebox schemas so we have to define it again here.
 *
 * TypeScript can't enforce types when a bitmask is involved, so these are the semantics of
 * `controlFlags`:
 * * If `controlFlags & StreamOpenBit == StreamOpenBit`, `streamId` must be set to a unique value
 *   (suggestion: use `nanoid`).
 * * If `controlFlags & StreamOpenBit == StreamOpenBit`, `serviceName` and `procedureName` must be set.
 * * If `controlFlags & StreamClosedBit == StreamClosedBit` and the kind is `stream` or `subscription`,
 *   `payload` should be discarded (usually contains a control message).
 * * If `controlFlags & AckBit == AckBit`, the message is an explicit acknowledgement message and doesn't
 *   contain any payload that is relevant to the application so should not be delivered.
 * @template Payload The type of the payload.
 */
export interface TransportMessage<Payload = unknown> {
  id: string;
  from: TransportClientId;
  to: TransportClientId;
  seq: number;
  ack: number;
  serviceName?: string;
  procedureName?: string;
  streamId: string;
  controlFlags: number;
  tracing?: PropagationContext;
  payload: Payload;
}

/**
 * A transport message as it may appear on the wire: `from` and `to` are absent
 * when the sender negotiated {@link CompactRoutingCapability}. Sessions
 * normalize these into a {@link TransportMessage} before dispatching them.
 */
export type WireTransportMessage<Payload = unknown> = Omit<
  TransportMessage<Payload>,
  'from' | 'to'
> &
  Partial<Pick<TransportMessage<Payload>, 'from' | 'to'>>;

/**
 * Whether a wire message carries both routing fields. Handshake messages must,
 * since they are what establishes the session's peers in the first place.
 */
export function isFullyRoutedMessage<Payload>(
  msg: WireTransportMessage<Payload>,
): msg is TransportMessage<Payload> {
  return typeof msg.from === 'string' && typeof msg.to === 'string';
}

export type PartialTransportMessage<Payload = unknown> = Omit<
  TransportMessage<Payload>,
  'id' | 'from' | 'to' | 'seq' | 'ack'
>;

export function handshakeRequestMessage({
  from,
  to,
  sessionId,
  expectedSessionState,
  metadata,
  tracing,
  capabilities = [CompactRoutingCapability],
}: {
  from: TransportClientId;
  to: TransportClientId;
  sessionId: string;
  expectedSessionState: Static<
    typeof ControlMessageHandshakeRequestSchema
  >['expectedSessionState'];
  metadata?: unknown;
  tracing?: PropagationContext;
  capabilities?: Array<string>;
}): TransportMessage<Static<typeof ControlMessageHandshakeRequestSchema>> {
  return {
    id: generateId(),
    from,
    to,
    seq: 0,
    ack: 0,
    streamId: generateId(),
    controlFlags: 0,
    tracing,
    payload: {
      type: 'HANDSHAKE_REQ',
      protocolVersion: currentProtocolVersion,
      sessionId,
      expectedSessionState,
      metadata,
      capabilities,
    } satisfies Static<typeof ControlMessageHandshakeRequestSchema>,
  };
}

/**
 * This is a reason that can be given during the handshake to indicate that the peer has the wrong
 * session state.
 */
export const SESSION_STATE_MISMATCH = 'session state mismatch';

export function handshakeResponseMessage<
  RejectionCodeSchema extends CustomHandshakeErrorCodeSchema,
>({
  from,
  to,
  status,
}: {
  from: TransportClientId;
  to: TransportClientId;
  // the code may be a custom rejection code, which is only
  // known to peers that registered it in their handshake options
  status:
    | { ok: true; sessionId: string; capabilities?: Array<string> }
    | {
        ok: false;
        reason: string;
        code: HandshakeErrorCode<RejectionCodeSchema>;
      };
}): TransportMessage<Static<typeof ControlMessageHandshakeResponseSchema>> {
  return {
    id: generateId(),
    from,
    to,
    seq: 0,
    ack: 0,
    streamId: generateId(),
    controlFlags: 0,
    payload: {
      type: 'HANDSHAKE_RESP',
      status: status as Static<
        typeof ControlMessageHandshakeResponseSchema
      >['status'],
    },
  };
}

export function closeStreamMessage(streamId: string): PartialTransportMessage {
  return {
    streamId,
    controlFlags: ControlFlags.StreamClosedBit,
    payload: {
      type: 'CLOSE' as const,
    } satisfies Static<typeof ControlMessagePayloadSchema>,
  };
}

export function rehandshakeRequestMessage(): PartialTransportMessage {
  return {
    streamId: RehandshakeStreamId,
    controlFlags: 0,
    payload: {
      type: 'REHANDSHAKE_REQ' as const,
    } satisfies Static<typeof ControlMessagePayloadSchema>,
  };
}

export function rehandshakeResponseMessage(
  metadata: unknown,
): PartialTransportMessage {
  return {
    streamId: RehandshakeStreamId,
    controlFlags: 0,
    payload: {
      type: 'REHANDSHAKE_RESP' as const,
      metadata,
    } satisfies Static<typeof ControlMessagePayloadSchema>,
  };
}

export function cancelMessage(
  streamId: string,
  payload: ErrResult<ErrorPayload>,
) {
  return {
    streamId,
    controlFlags: ControlFlags.StreamCancelBit,
    payload,
  };
}

/**
 * A type alias for a transport message with an opaque payload.
 * @template T - The type of the opaque payload.
 */
export type OpaqueTransportMessage = TransportMessage;
export type TransportClientId = string;

/**
 * An encoded message that is ready to be sent over the transport.
 * The seq number is kept to track which messages have been
 * acked by the peer and can be dropped from the send buffer.
 */
export interface EncodedTransportMessage {
  id: string;
  seq: number;
  msg: PartialTransportMessage;
  data: Uint8Array;
  /**
   * Whether `data` was encoded without `from` and `to`. A buffered compact
   * message must be re-encoded with routing before being replayed over a
   * connection that did not negotiate {@link CompactRoutingCapability}.
   */
  compactRouting: boolean;
}

/**
 * Checks if the given control flag (usually found in msg.controlFlag) is an ack message.
 * @param controlFlag - The control flag to check.
 * @returns True if the control flag contains the AckBit, false otherwise.
 */
export function isAck(controlFlag: number): boolean {
  /* eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison */
  return (controlFlag & ControlFlags.AckBit) === ControlFlags.AckBit;
}

/**
 * Checks if the given control flag (usually found in msg.controlFlag) is a stream open message.
 * @param controlFlag - The control flag to check.
 * @returns True if the control flag contains the StreamOpenBit, false otherwise.
 */
export function isStreamOpen(controlFlag: number): boolean {
  return (
    /* eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison */
    (controlFlag & ControlFlags.StreamOpenBit) === ControlFlags.StreamOpenBit
  );
}

/**
 * Checks if the given control flag (usually found in msg.controlFlag) is a stream close message.
 * @param controlFlag - The control flag to check.
 * @returns True if the control flag contains the StreamCloseBit, false otherwise.
 */
export function isStreamClose(controlFlag: number): boolean {
  return (
    /* eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison */
    (controlFlag & ControlFlags.StreamClosedBit) ===
    ControlFlags.StreamClosedBit
  );
}

/**
 * Checks if the given control flag (usually found in msg.controlFlag) is an cancel message.
 * @param controlFlag - The control flag to check.
 * @returns True if the control flag contains the CancelBit, false otherwise
 */
export function isStreamCancel(controlFlag: number): boolean {
  return (
    /* eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison */
    (controlFlag & ControlFlags.StreamCancelBit) ===
    ControlFlags.StreamCancelBit
  );
}
