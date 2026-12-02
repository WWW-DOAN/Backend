import amqp from 'amqplib';
import { config } from './config';
import { RABBITMQ } from '../../shared/contracts/events';
export { RABBITMQ };

let connection: amqp.ChannelModel | null = null;
let channel: amqp.ConfirmChannel | null = null;
let rabbitConnected = false;
let rabbitLastError: string | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempt = 0;
let shuttingDown = false;
let consumerHandler: ((routingKey: string, payload: any) => Promise<void>) | null = null;

const EXCHANGE_NAME = config.rabbitmq.exchange;

function reconnectDelay() {
  const baseMs = config.rabbitmq.reconnectInitialDelayMs;
  const maxMs = config.rabbitmq.reconnectMaxDelayMs;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, reconnectAttempt));
  const jitter = Math.floor(Math.random() * Math.min(baseMs, exponential) * 0.25);
  return exponential + jitter;
}

function scheduleReconnect(reason: string) {
  if (shuttingDown || reconnectTimer) return;

  const delayMs = reconnectDelay();
  reconnectAttempt += 1;
  rabbitLastError = reason;
  console.warn(`[RabbitMQ] Reconnecting in ${delayMs}ms: ${reason}`);

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    await connectRabbitMQ();
  }, delayMs);
}

export async function connectRabbitMQ(): Promise<void> {
  try {
    connection = await amqp.connect(config.rabbitmq.url);
    channel = await connection.createConfirmChannel();

    // Declare the exchange
    await channel.assertExchange(EXCHANGE_NAME, 'topic', { durable: true });

    rabbitConnected = true;
    rabbitLastError = null;
    reconnectAttempt = 0;
    console.log('RabbitMQ connected successfully');

    connection.connection.on('error', (err: Error) => {
      rabbitConnected = false;
      rabbitLastError = err?.message || 'RabbitMQ connection error';
      console.error('RabbitMQ connection error:', err.message);
    });

    connection.connection.on('close', () => {
      rabbitConnected = false;
      channel = null;
      connection = null;
      console.log('RabbitMQ connection closed');
      scheduleReconnect('connection closed');
    });

    if (consumerHandler) {
      await startConsumer(consumerHandler);
    }
  } catch (error: any) {
    rabbitConnected = false;
    rabbitLastError = error?.message || 'Unknown RabbitMQ error';
    console.error('Failed to connect to RabbitMQ:', error?.message);
    scheduleReconnect(rabbitLastError || 'Unknown RabbitMQ error');
  }
}

export async function closeRabbitMQ(): Promise<void> {
  try {
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (channel) {
      await channel.close();
      channel = null;
    }
    if (connection) {
      await connection.close();
      connection = null;
    }
    rabbitConnected = false;
    console.log('RabbitMQ closed');
  } catch (error) {
    console.error('Error closing RabbitMQ:', error);
  }
}

export function getRabbitMQStatus() {
  return {
    connected: rabbitConnected,
    lastError: rabbitLastError,
  };
}

// Event publishing functions
export async function publishEvent(routingKey: string, payload: any, confirmed = false): Promise<boolean> {
  if (!channel || !rabbitConnected) {
    console.warn('RabbitMQ not connected, skipping event publish:', routingKey);
    return false;
  }

  try {
    const message = Buffer.from(JSON.stringify(payload));
    if (confirmed) {
      const publisher = channel;
      return await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => resolve(false), 5000);
        try {
          publisher.publish(EXCHANGE_NAME, routingKey, message, { persistent: true }, (error) => {
            clearTimeout(timeout);
            resolve(!error);
          });
        } catch {
          clearTimeout(timeout);
          resolve(false);
        }
      });
    }
    return channel.publish(EXCHANGE_NAME, routingKey, message, { persistent: true });
  } catch (error) {
    console.error('Failed to publish event:', routingKey, error);
    return false;
  }
}

export async function startConsumer(
  handler: (routingKey: string, payload: any) => Promise<void>,
): Promise<void> {
  consumerHandler = handler;
  if (!channel || !rabbitConnected) {
    console.warn('RabbitMQ not connected, cannot start consumer');
    return;
  }

  try {
    const queue = await channel.assertQueue('chat-service.cqrs', {
      durable: true,
      exclusive: false,
      autoDelete: false,
    });

    await channel.bindQueue(queue.queue, EXCHANGE_NAME, RABBITMQ.ROUTING_KEYS.MESSAGE_SENT);
    await channel.bindQueue(queue.queue, EXCHANGE_NAME, RABBITMQ.ROUTING_KEYS.MESSAGE_DELETED);
    await channel.bindQueue(queue.queue, EXCHANGE_NAME, RABBITMQ.ROUTING_KEYS.REACTION_ADDED);
    await channel.bindQueue(queue.queue, EXCHANGE_NAME, RABBITMQ.ROUTING_KEYS.REACTION_REMOVED);
    await channel.bindQueue(queue.queue, EXCHANGE_NAME, 'user.*');

    await channel.consume(queue.queue, async (msg) => {
      if (!msg) return;
      try {
        const payload = JSON.parse(msg.content.toString());
        await handler(msg.fields.routingKey, payload);
        channel!.ack(msg);
      } catch (error) {
        console.error('[Consumer] Error processing event:', error);
        channel!.nack(msg, false, false);
      }
    });

    console.log(`[Consumer] Listening on queue="${queue.queue}" for exchange="${EXCHANGE_NAME}"`);
  } catch (error) {
    console.error('Failed to start consumer:', error);
  }
}

// Event types and publishers
export interface ChatEvent {
  event: string;
  timestamp: string;
  data: any;
}

export async function publishNewMessage(payload: {
  messageId: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  content: string;
  contentType: string;
  createdAt: string;
  attachments?: any[];
  receiverIds: string[];
  allMemberIds: string[];
  conversationType?: string;
  conversationTitle?: string;
  conversationAvatar?: string;
  replyToId?: string | null;
}, confirmed = false): Promise<boolean> {
  const event: ChatEvent = {
    event: 'message.sent',
    timestamp: new Date().toISOString(),
    data: payload,
  };
  return publishEvent(RABBITMQ.ROUTING_KEYS.MESSAGE_SENT, event, confirmed);
}

export async function publishMessageRead(payload: {
  messageId: string;
  conversationId: string;
  userId: string;
  readAt: string;
}): Promise<boolean> {
  const event: ChatEvent = {
    event: 'message.read',
    timestamp: new Date().toISOString(),
    data: payload,
  };
  return publishEvent(RABBITMQ.ROUTING_KEYS.MESSAGE_READ, event);
}

export async function publishUserOnline(payload: {
  userId: string;
  online: boolean;
}): Promise<boolean> {
  const event: ChatEvent = {
    event: 'user.online',
    timestamp: new Date().toISOString(),
    data: payload,
  };
  return publishEvent(RABBITMQ.ROUTING_KEYS.USER_ONLINE, event);
}

export async function publishMessageDeleted(payload: {
  messageId: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  deletedAt: string;
  allMemberIds: string[];
}): Promise<boolean> {
  const event: ChatEvent = {
    event: 'message.deleted',
    timestamp: new Date().toISOString(),
    data: payload,
  };
  return publishEvent(RABBITMQ.ROUTING_KEYS.MESSAGE_DELETED, event);
}

export async function publishReactionAdded(payload: {
  messageId: string;
  conversationId: string;
  userId: string;
  emoji: string;
  allMemberIds: string[];
}): Promise<boolean> {
  const event: ChatEvent = {
    event: 'message.reaction.added',
    timestamp: new Date().toISOString(),
    data: payload,
  };
  return publishEvent(RABBITMQ.ROUTING_KEYS.REACTION_ADDED, event);
}

export async function publishReactionRemoved(payload: {
  messageId: string;
  conversationId: string;
  userId: string;
  emoji: string;
  allMemberIds: string[];
}): Promise<boolean> {
  const event: ChatEvent = {
    event: 'message.reaction.removed',
    timestamp: new Date().toISOString(),
    data: payload,
  };
  return publishEvent(RABBITMQ.ROUTING_KEYS.REACTION_REMOVED, event);
}

export async function publishTyping(payload: {
  conversationId: string;
  userId: string;
  isTyping: boolean;
}): Promise<boolean> {
  const event: ChatEvent = {
    event: payload.isTyping ? 'typing.start' : 'typing.stop',
    timestamp: new Date().toISOString(),
    data: payload,
  };
  return publishEvent(
    payload.isTyping ? RABBITMQ.ROUTING_KEYS.TYPING_START : RABBITMQ.ROUTING_KEYS.TYPING_STOP,
    event,
  );
}
