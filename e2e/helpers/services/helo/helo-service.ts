import {
  type FakeHeloBehavior,
  type FakeHeloServer,
  type ForwardedUnsubscribe,
  type HeloEvent,
  type HeloSuppressionReason,
  type SentMessage,
} from './fake-helo-server';

export class HeloTestService {
  private readonly server: FakeHeloServer;

  constructor(server: FakeHeloServer) {
    this.server = server;
  }

  getMessages(): SentMessage[] {
    return this.server.messages;
  }

  getLastMessage(): SentMessage | undefined {
    return this.server.messages.at(-1);
  }

  getMessageCount(): number {
    return this.server.messages.length;
  }

  getMessagesForRecipient(email: string): SentMessage[] {
    return this.server.messages.filter((message) => message.to === email);
  }

  async waitForMessages(count: number = 1, timeoutMs: number = 30000): Promise<SentMessage[]> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      const messages = this.getMessages();
      if (messages.length >= count) {
        return messages;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 500);
      });
    }

    throw new Error(
      `Timeout after ${timeoutMs}ms waiting for ${count} Helo message(s), got ${this.getMessageCount()}`,
    );
  }

  clearMessages(): void {
    this.server.clearMessages();
  }

  getEvents(): HeloEvent[] {
    return this.server.events;
  }

  addEvent(event: Parameters<FakeHeloServer['addEvent']>[0]): HeloEvent {
    return this.server.addEvent(event);
  }

  suppress(email: string, reason?: HeloSuppressionReason): void {
    this.server.suppress(email, reason);
  }

  /** The one-click unsubscribes the proxy forwarded to Ghost */
  getUnsubscribes(): ForwardedUnsubscribe[] {
    return this.server.unsubscribes;
  }

  configure(behavior: Partial<FakeHeloBehavior>): FakeHeloBehavior {
    return this.server.configure(behavior);
  }
}
