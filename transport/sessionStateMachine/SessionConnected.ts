import type { Static } from 'typebox';
import {
  ControlFlags,
  ControlMessageAckSchema,
  EncodedTransportMessage,
  OpaqueTransportMessage,
  PartialTransportMessage,
  RehandshakeStreamId,
  rehandshakeRequestMessage,
  isAck,
} from '../message';
import {
  IdentifiedSession,
  IdentifiedSessionListeners,
  IdentifiedSessionProps,
  SessionState,
} from './common';
import { Connection } from '../connection';
import { SpanStatusCode } from '@opentelemetry/api';
import { SendBufferResult, SendResult } from '../results';

export interface SessionConnectedListeners extends IdentifiedSessionListeners {
  onConnectionErrored: (err: unknown) => void;
  onConnectionClosed: () => void;
  onMessage: (msg: OpaqueTransportMessage) => void;
  /**
   * A frame arrived on the reserved re-handshake stream. The transport consumes
   * it to drive the follow-up handshake rather than surfacing it to the router.
   */
  onRehandshake: (msg: OpaqueTransportMessage) => void;
  /**
   * A scheduled re-handshake went unanswered within its deadline. Only the server
   * arms this (via {@link SessionConnected.scheduleRehandshake}); it tears the
   * session down rather than keep serving a credential past its expiry.
   */
  onRehandshakeTimeout?: () => void;
  onInvalidMessage: (reason: string) => void;
}

export interface SessionConnectedProps<ConnType extends Connection>
  extends IdentifiedSessionProps {
  conn: ConnType;
  listeners: SessionConnectedListeners;
}

/*
 * A session that is connected and can send and receive messages.
 * See transitions.ts for valid transitions.
 */
export class SessionConnected<
  ConnType extends Connection,
> extends IdentifiedSession {
  readonly state = SessionState.Connected as const;
  conn: ConnType;
  listeners: SessionConnectedListeners;

  private heartbeatHandle?: ReturnType<typeof setInterval> | undefined;
  private heartbeatWatchdog?: ReturnType<typeof setInterval> | undefined;
  private lastInboundAt = Date.now();
  private isActivelyHeartbeating = false;
  private rehandshakeTimer?: ReturnType<typeof setTimeout> | undefined;
  private credentialExpiry?: number | undefined;
  private receiverAckTimer?: ReturnType<typeof setTimeout>;
  private pendingReceiverAckMessages = 0;

  updateBookkeeping(ack: number, seq: number) {
    this.sendBuffer = this.sendBuffer.filter((msg) => {
      if (msg.seq >= ack) return true;
      const stream = this.streamSendBuffers.get(msg.msg.streamId);
      if (stream) {
        stream.size--;
        if (!this.isSendBufferFull(msg.msg.streamId)) {
          stream.waiter?.resolve();
          stream.waiter = undefined;
        }
        if (stream.size === 0) this.streamSendBuffers.delete(msg.msg.streamId);
      }

      return false;
    });
    this.ack = seq + 1;
    this.lastInboundAt = Date.now();
    if (!this.isSendBufferFull()) this.notifySendBufferDrain();
  }

  private assertSendOrdering(encodedMsg: EncodedTransportMessage) {
    if (encodedMsg.seq > this.seqSent + 1) {
      const msg = `invariant violation: would have sent out of order msg (seq: ${encodedMsg.seq}, expected: ${this.seqSent} + 1)`;
      this.log?.error(msg, {
        ...this.loggingMetadata,
        tags: ['invariant-violation'],
      });

      throw new Error(msg);
    }
  }

  send(msg: PartialTransportMessage): SendResult {
    const encodeResult = this.encodeMsg(msg);
    if (!encodeResult.ok) {
      return encodeResult;
    }

    const encodedMsg = encodeResult.value;
    this.assertSendOrdering(encodedMsg);
    this.bufferMessage(encodedMsg);

    // A synchronous connection can deliver more inbound messages during send.
    // Only clear the batch covered by the ACK we just encoded.
    this.clearReceiverAck();
    const sent = this.conn.send(encodedMsg.data);
    if (!sent) {
      const reason = 'failed to send message';
      this.listeners.onMessageSendFailure(
        { ...encodedMsg.msg, seq: encodedMsg.seq },
        reason,
      );

      return { ok: false, reason };
    }

    this.seqSent = encodedMsg.seq;

    return { ok: true, value: encodedMsg.id };
  }

  constructor(props: SessionConnectedProps<ConnType>) {
    super(props);
    this.conn = props.conn;
    this.listeners = props.listeners;

    this.conn.setDataListener(this.onMessageData);
    this.conn.setCloseListener(this.listeners.onConnectionClosed);
    this.conn.setErrorListener(this.listeners.onConnectionErrored);
  }

  sendBufferedMessages(): SendBufferResult {
    // send any buffered messages
    // dont explicity clear the buffer, we'll just filter out old messages
    // when we receive an ack
    if (this.sendBuffer.length > 0) {
      this.log?.info(
        `sending ${
          this.sendBuffer.length
        } buffered messages, starting at seq ${this.nextSeq()}`,
        this.loggingMetadata,
      );

      for (const msg of this.sendBuffer) {
        this.assertSendOrdering(msg);

        // a message buffered while a previous connection had negotiated compact
        // routing can't be replayed as-is to a peer that expects `from`/`to`
        if (msg.compactRouting && !this.compactRouting) {
          const rerouted = this.addRouting(msg);
          if (!rerouted.ok) {
            this.listeners.onMessageSendFailure(
              { ...msg.msg, seq: msg.seq },
              rerouted.reason,
            );

            return rerouted;
          }
        }

        const sent = this.conn.send(msg.data);
        if (!sent) {
          const reason = 'failed to send buffered message';
          this.listeners.onMessageSendFailure(
            { ...msg.msg, seq: msg.seq },
            reason,
          );

          return { ok: false, reason };
        }

        this.seqSent = msg.seq;
      }
    }

    return { ok: true, value: undefined };
  }

  /**
   * Re-encodes a buffered compact message in place so it carries `from` and
   * `to`. Its id, seq and ack are preserved so the peer still deduplicates it.
   */
  private addRouting(msg: EncodedTransportMessage): SendBufferResult {
    const decoded = this.codec.fromBuffer(msg.data);
    if (!decoded.ok) {
      return {
        ok: false,
        reason: `failed to decode buffered message: ${decoded.reason}`,
      };
    }

    const encoded = this.codec.toBuffer({
      ...decoded.value,
      from: this.from,
      to: this.to,
    });
    if (!encoded.ok) {
      return {
        ok: false,
        reason: `failed to re-encode buffered message: ${encoded.reason}`,
      };
    }

    msg.data = encoded.value;
    msg.compactRouting = false;

    return { ok: true, value: undefined };
  }

  get loggingMetadata() {
    return {
      ...super.loggingMetadata,
      ...this.conn.loggingMetadata,
    };
  }

  /**
   * Arms the watchdog that closes the connection once the peer stops sending.
   *
   * A single interval for the lifetime of the session compares wall time against
   * the last inbound message, so a busy session does not allocate a timer per
   * frame. Elapsed time comes from {@link Date.now}, thus a throttled or suspended
   * timer can only delay detection of a dead connection, never report a heartbeat
   * as missed while messages keep arriving.
   */
  startHeartbeatWatchdog() {
    const maxMisses = this.options.heartbeatsUntilDead;
    const missDuration = maxMisses * this.options.heartbeatIntervalMs;
    this.heartbeatWatchdog = setInterval(() => {
      if (Date.now() - this.lastInboundAt < missDuration) {
        return;
      }

      // the peer is gone, so nothing will refresh the deadline: stop checking
      this.clearHeartbeatWatchdog();

      this.log?.info(
        `closing connection to ${this.to} due to inactivity (missed ${maxMisses} heartbeats which is ${missDuration}ms)`,
        this.loggingMetadata,
      );
      this.telemetry.span.addEvent(
        'closing connection due to missing heartbeat',
      );

      this.conn.close();
    }, this.options.heartbeatIntervalMs);
  }

  private clearHeartbeatWatchdog() {
    if (this.heartbeatWatchdog) {
      clearInterval(this.heartbeatWatchdog);
      this.heartbeatWatchdog = undefined;
    }
  }

  startActiveHeartbeat() {
    this.isActivelyHeartbeating = true;
    this.heartbeatHandle = setInterval(() => {
      this.sendHeartbeat();
    }, this.options.heartbeatIntervalMs);
  }

  private sendHeartbeat(): void {
    this.log?.debug('sending heartbeat', this.loggingMetadata);
    const heartbeat = {
      streamId: 'heartbeat',
      controlFlags: ControlFlags.AckBit,
      payload: {
        type: 'ACK',
      } satisfies Static<typeof ControlMessageAckSchema>,
    } satisfies PartialTransportMessage;

    this.send(heartbeat);
  }

  private clearReceiverAck(): void {
    if (this.receiverAckTimer !== undefined) {
      clearTimeout(this.receiverAckTimer);
      this.receiverAckTimer = undefined;
    }
    this.pendingReceiverAckMessages = 0;
  }

  private scheduleReceiverAck(): void {
    const options = this.options.receiverAck;
    if (!options) {
      return;
    }

    this.pendingReceiverAckMessages++;
    if (this.pendingReceiverAckMessages >= options.maxMessages) {
      this.sendHeartbeat();

      return;
    }
    this.receiverAckTimer ??= setTimeout(() => {
      this.receiverAckTimer = undefined;
      this.sendHeartbeat();
    }, options.maxDelayMs);
  }

  /**
   * Schedules the next proactive re-handshake from the credential's expiry. The
   * server calls this after each (re)validation, mirroring {@link startActiveHeartbeat}:
   * once armed the session drives the exchange itself — one handshake window before
   * expiry it sends a re-handshake request and waits for the response, firing
   * {@link SessionConnectedListeners.onRehandshakeTimeout} if none arrives in time.
   * Passing `undefined` (a credential that never expires) cancels any schedule.
   */
  scheduleRehandshake(expiry: number | undefined) {
    this.clearRehandshakeTimer();
    this.credentialExpiry = expiry;
    if (expiry === undefined) {
      return;
    }

    // re-handshake one window before expiry so the exchange resolves (a refresh
    // lands, or the deadline below tears the session down) by the time it expires
    const delayMs = expiry - this.options.handshakeTimeoutMs - Date.now();
    this.rehandshakeTimer = setTimeout(
      () => {
        this.rehandshakeTimer = undefined;
        this.sendRehandshakeRequest();
      },
      Math.max(0, delayMs),
    );
  }

  /**
   * Sends a re-handshake request immediately and arms the response deadline,
   * bypassing the expiry schedule. Returns false if the request couldn't be sent.
   */
  requestRehandshakeNow(): boolean {
    this.clearRehandshakeTimer();

    return this.sendRehandshakeRequest();
  }

  private sendRehandshakeRequest(): boolean {
    const res = this.send(rehandshakeRequestMessage());
    if (!res.ok) {
      // the send failure already tore the session down via onMessageSendFailure
      return false;
    }

    // clamp the deadline to the credential's remaining life, so one validated with
    // little time left is still torn down by expiry rather than a full window later
    const deadlineMs =
      this.credentialExpiry !== undefined
        ? Math.min(
            this.options.handshakeTimeoutMs,
            this.credentialExpiry - Date.now(),
          )
        : this.options.handshakeTimeoutMs;
    this.rehandshakeTimer = setTimeout(
      () => {
        this.rehandshakeTimer = undefined;
        this.listeners.onRehandshakeTimeout?.();
      },
      Math.max(0, deadlineMs),
    );

    return true;
  }

  clearRehandshakeTimer() {
    if (this.rehandshakeTimer) {
      clearTimeout(this.rehandshakeTimer);
      this.rehandshakeTimer = undefined;
    }
  }

  onMessageData = (msg: Uint8Array) => {
    const parsedMsgRes = this.codec.fromBuffer(msg);
    if (!parsedMsgRes.ok) {
      this.listeners.onInvalidMessage(
        `could not parse message: ${parsedMsgRes.reason}`,
      );

      return;
    }

    const wireMsg = parsedMsgRes.value;

    // messages must originate from this session's peer
    if (wireMsg.from !== undefined && wireMsg.from !== this.to) {
      this.listeners.onInvalidMessage(
        `received message with 'from' (${wireMsg.from}) that does not match the session peer (${this.to})`,
      );

      return;
    }

    // a peer that negotiated compact routing omits `from`/`to`: the handshake
    // already pinned both ends of this session, so fill them in from it
    // (in place, to avoid an extra allocation on the hot receive path)
    wireMsg.from ??= this.to;
    wireMsg.to ??= this.from;
    const parsedMsg = wireMsg as OpaqueTransportMessage;

    // check message ordering here
    if (parsedMsg.seq !== this.ack) {
      if (parsedMsg.seq < this.ack) {
        this.log?.debug(
          `received duplicate msg (got seq: ${parsedMsg.seq}, wanted seq: ${this.ack}), discarding`,
          {
            ...this.loggingMetadata,
            transportMessage: parsedMsg,
          },
        );
      } else {
        const reason = `received out-of-order msg, closing connection (got seq: ${parsedMsg.seq}, wanted seq: ${this.ack})`;
        this.log?.error(reason, {
          ...this.loggingMetadata,
          transportMessage: parsedMsg,
          tags: ['invariant-violation'],
        });

        this.telemetry.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: reason,
        });

        // try to recover by closing the connection and re-handshaking
        // with the session intact
        this.conn.close();
      }

      return;
    }

    // message is ok to update bookkeeping with
    this.log?.debug(`received msg`, {
      ...this.loggingMetadata,
      transportMessage: parsedMsg,
    });

    this.updateBookkeeping(parsedMsg.ack, parsedMsg.seq);

    // dispatch directly if its not an explicit ack
    if (!isAck(parsedMsg.controlFlags)) {
      this.scheduleReceiverAck();
      // re-handshake frames ride a reserved stream and are consumed by the
      // transport, never surfaced to the router (same as the acks handled below)
      if (parsedMsg.streamId === RehandshakeStreamId) {
        this.listeners.onRehandshake(parsedMsg);

        return;
      }

      this.listeners.onMessage(parsedMsg);

      return;
    }

    // discard acks (unless we aren't heartbeating in which case just respond)
    this.log?.debug(`discarding msg (ack bit set)`, {
      ...this.loggingMetadata,
      transportMessage: parsedMsg,
    });

    // if we are not actively heartbeating, we are in passive
    // heartbeat mode and should send a response to the ack
    if (!this.isActivelyHeartbeating) {
      this.sendHeartbeat();
    }
  };

  _handleStateExit(): void {
    super._handleStateExit();
    this.conn.removeDataListener();
    this.conn.removeCloseListener();
    this.conn.removeErrorListener();

    if (this.heartbeatHandle) {
      clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = undefined;
    }

    this.clearHeartbeatWatchdog();
    this.clearRehandshakeTimer();
    this.clearReceiverAck();
  }

  _handleClose(): void {
    super._handleClose();
    this.conn.close();
  }
}
