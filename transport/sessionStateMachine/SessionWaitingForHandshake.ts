import type { Static } from 'typebox';
import { Connection } from '../connection';
import {
  HandshakeErrorResponseCodes,
  isFullyRoutedMessage,
  OpaqueTransportMessage,
  TransportMessage,
} from '../message';
import { CommonSession, CommonSessionProps, SessionState } from './common';
import { SendResult } from '../results';

export interface SessionWaitingForHandshakeListeners {
  onConnectionErrored: (err: unknown) => void;
  onConnectionClosed: () => void;
  onHandshake: (msg: OpaqueTransportMessage) => void;
  onInvalidHandshake: (
    reason: string,
    code: Static<typeof HandshakeErrorResponseCodes>,
  ) => void;

  // timeout related
  onHandshakeTimeout: () => void;
}

export interface SessionWaitingForHandshakeProps<ConnType extends Connection>
  extends CommonSessionProps {
  conn: ConnType;
  listeners: SessionWaitingForHandshakeListeners;
}

/*
 * Server-side session that has a connection but is waiting for the client to identify itself.
 * See transitions.ts for valid transitions.
 */
export class SessionWaitingForHandshake<
  ConnType extends Connection,
> extends CommonSession {
  readonly state = SessionState.WaitingForHandshake as const;
  conn: ConnType;
  listeners: SessionWaitingForHandshakeListeners;

  handshakeTimeout?: ReturnType<typeof setTimeout>;

  constructor(props: SessionWaitingForHandshakeProps<ConnType>) {
    super(props);
    this.conn = props.conn;
    this.listeners = props.listeners;

    this.handshakeTimeout = setTimeout(() => {
      this.listeners.onHandshakeTimeout();
    }, this.options.handshakeTimeoutMs);

    this.conn.setDataListener(this.onHandshakeData);
    this.conn.setErrorListener(this.listeners.onConnectionErrored);
    this.conn.setCloseListener(this.listeners.onConnectionClosed);
  }

  get loggingMetadata() {
    return {
      clientId: this.from,
      connId: this.conn.id,
      ...this.conn.loggingMetadata,
    };
  }

  onHandshakeData = (msg: Uint8Array) => {
    const parsedMsgRes = this.codec.fromBuffer(msg);
    if (!parsedMsgRes.ok) {
      this.listeners.onInvalidHandshake(
        `could not parse handshake message: ${parsedMsgRes.reason}`,
        'MALFORMED_HANDSHAKE',
      );

      return;
    }

    // the handshake is what establishes who the peers are, so it must always
    // carry both routing fields regardless of negotiated capabilities
    if (!isFullyRoutedMessage(parsedMsgRes.value)) {
      this.listeners.onInvalidHandshake(
        `handshake message is missing 'from' or 'to'`,
        'MALFORMED_HANDSHAKE',
      );

      return;
    }

    // after this fires, the listener is responsible for transitioning the session
    // and thus removing the handshake timeout
    this.listeners.onHandshake(parsedMsgRes.value);
  };

  sendHandshake(msg: TransportMessage): SendResult {
    const buff = this.codec.toBuffer(msg);
    if (!buff.ok) {
      return buff;
    }

    const sent = this.conn.send(buff.value);
    if (!sent) {
      return {
        ok: false,
        reason: 'failed to send handshake',
      };
    }

    return {
      ok: true,
      value: msg.id,
    };
  }

  _handleStateExit(): void {
    this.conn.removeDataListener();
    this.conn.removeErrorListener();
    this.conn.removeCloseListener();
    clearTimeout(this.handshakeTimeout);
    this.handshakeTimeout = undefined;
  }

  _handleClose(): void {
    this.conn.close();
  }
}
