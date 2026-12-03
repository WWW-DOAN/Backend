package chatapp.realtimeservice.config;

import chatapp.realtimeservice.security.JwtTokenProvider;
import chatapp.realtimeservice.service.ConversationAccessService;
import org.junit.jupiter.api.Test;
import org.springframework.messaging.Message;
import org.springframework.messaging.MessageChannel;
import org.springframework.messaging.MessagingException;
import org.springframework.messaging.simp.config.ChannelRegistration;
import org.springframework.messaging.simp.stomp.StompCommand;
import org.springframework.messaging.simp.stomp.StompHeaderAccessor;
import org.springframework.messaging.support.ChannelInterceptor;
import org.springframework.messaging.support.MessageBuilder;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.messaging.SessionDisconnectEvent;

import java.util.List;
import java.nio.charset.StandardCharsets;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class WebSocketSessionTest {
    static class Registration extends ChannelRegistration {
        List<ChannelInterceptor> interceptors() { return getInterceptors(); }
    }

    private Message<byte[]> frame(StompCommand command) {
        StompHeaderAccessor headers = StompHeaderAccessor.create(command);
        headers.setSessionId("browser-1");
        headers.setNativeHeader("Authorization", "Bearer old-session");
        headers.setDestination("/user/queue/messages");
        headers.setLeaveMutable(true);
        return MessageBuilder.createMessage(new byte[0], headers.getMessageHeaders());
    }

    @Test
    void aReplacedSessionCannotConnectSendSubscribeOrReceive() {
        JwtTokenProvider tokens = mock(JwtTokenProvider.class);
        when(tokens.getUserIdFromToken("Bearer old-session")).thenReturn("user-1");
        WebSocketConfig config = new WebSocketConfig(tokens, mock(ConversationAccessService.class));
        Registration inbound = new Registration();
        Registration outbound = new Registration();
        config.configureClientInboundChannel(inbound);
        config.configureClientOutboundChannel(outbound);
        ChannelInterceptor input = inbound.interceptors().getFirst();
        ChannelInterceptor output = outbound.interceptors().getFirst();
        MessageChannel channel = mock(MessageChannel.class);

        assertNotNull(input.preSend(frame(StompCommand.CONNECT), channel));
        assertNotNull(output.preSend(frame(StompCommand.MESSAGE), channel));

        when(tokens.getUserIdFromToken("Bearer old-session")).thenReturn(null);
        assertThrows(MessagingException.class, () -> input.preSend(frame(StompCommand.SEND), channel));
        assertThrows(MessagingException.class, () -> input.preSend(frame(StompCommand.SUBSCRIBE), channel));
        assertThrows(MessagingException.class, () -> input.preSend(frame(StompCommand.CONNECT), channel));
        assertNull(output.preSend(frame(StompCommand.MESSAGE), channel));
    }

    @Test
    void disconnectedSessionsLoseTheirStoredCredentials() {
        JwtTokenProvider tokens = mock(JwtTokenProvider.class);
        when(tokens.getUserIdFromToken("Bearer old-session")).thenReturn("user-1");
        WebSocketConfig config = new WebSocketConfig(tokens, mock(ConversationAccessService.class));
        Registration inbound = new Registration();
        Registration outbound = new Registration();
        config.configureClientInboundChannel(inbound);
        config.configureClientOutboundChannel(outbound);
        MessageChannel channel = mock(MessageChannel.class);
        Message<byte[]> connect = frame(StompCommand.CONNECT);
        inbound.interceptors().getFirst().preSend(connect, channel);
        config.onSessionDisconnect(new SessionDisconnectEvent(this, connect, "browser-1", CloseStatus.NORMAL));
        assertNull(outbound.interceptors().getFirst().preSend(frame(StompCommand.MESSAGE), channel));
    }

    private Message<byte[]> callSignal(String destination, String body) {
        StompHeaderAccessor headers = StompHeaderAccessor.create(StompCommand.SEND);
        headers.setSessionId("browser-1");
        headers.setUser(() -> "user-1");
        headers.setDestination(destination);
        headers.setLeaveMutable(true);
        return MessageBuilder.createMessage(body.getBytes(StandardCharsets.UTF_8), headers.getMessageHeaders());
    }

    @Test
    void blockedMembersCannotSendCallSignalsButCanHangUpAndReceiveHistory() {
        JwtTokenProvider tokens = mock(JwtTokenProvider.class);
        when(tokens.getUserIdFromToken("Bearer old-session")).thenReturn("user-1");
        ConversationAccessService access = mock(ConversationAccessService.class);
        when(access.isMember("user-1", "direct")).thenReturn(true);
        WebSocketConfig config = new WebSocketConfig(tokens, access);
        Registration registration = new Registration();
        config.configureClientInboundChannel(registration);
        ChannelInterceptor input = registration.interceptors().getFirst();
        MessageChannel channel = mock(MessageChannel.class);
        input.preSend(frame(StompCommand.CONNECT), channel);
        String body = "{\"conversation_id\":\"direct\"}";

        for (String signal : List.of("offer", "answer", "ice-candidate", "ready", "media-state")) {
            assertNull(input.preSend(callSignal("/app/call." + signal, body), channel));
        }
        assertNotNull(input.preSend(callSignal("/app/call.hangup", body), channel));
        assertNotNull(input.preSend(callSignal("/app/message.read", body), channel));
        assertNull(input.preSend(callSignal("/app/call.offer", "{}"), channel));

        when(access.canSignalCall("user-1", "direct")).thenReturn(true);
        assertNotNull(input.preSend(callSignal("/app/call.offer", body), channel));
        when(access.canSignalCall("user-1", "direct")).thenReturn(false);
        assertNull(input.preSend(callSignal("/app/call.offer", body), channel));
    }
}
