package chatapp.realtimeservice.config;

import chatapp.realtimeservice.security.JwtTokenProvider;
import chatapp.realtimeservice.security.UserPrincipal;
import chatapp.realtimeservice.service.ConversationAccessService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.lang.NonNull;
import org.springframework.messaging.Message;
import org.springframework.messaging.MessageChannel;
import org.springframework.messaging.MessagingException;
import org.springframework.messaging.simp.config.ChannelRegistration;
import org.springframework.messaging.simp.config.MessageBrokerRegistry;
import org.springframework.messaging.simp.stomp.StompCommand;
import org.springframework.messaging.simp.stomp.StompHeaderAccessor;
import org.springframework.messaging.support.ChannelInterceptor;
import org.springframework.messaging.support.MessageHeaderAccessor;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.socket.config.annotation.EnableWebSocketMessageBroker;
import org.springframework.web.socket.config.annotation.StompEndpointRegistry;
import org.springframework.web.socket.config.annotation.WebSocketMessageBrokerConfigurer;

import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@Configuration
@EnableWebSocketMessageBroker
public class WebSocketConfig implements WebSocketMessageBrokerConfigurer {

    private static final Logger logger = LoggerFactory.getLogger(WebSocketConfig.class);
    private static final Pattern CONVERSATION_TOPIC =
            Pattern.compile("^/topic/conv\\.([^/]+)(?:/.*)?$");
    private static final Pattern USER_TOPIC =
            Pattern.compile("^/topic/(?:user-messages|user-conversations)/([^/]+)$");
    private static final ObjectMapper OBJECT_MAPPER = new ObjectMapper();

    private final JwtTokenProvider jwtTokenProvider;
    private final ConversationAccessService conversationAccessService;

    @Value("${app.allowed-origins:*}")
    private String allowedOrigins;

    @Value("${broker.relay.enabled:false}")
    private boolean brokerRelayEnabled;

    @Value("${broker.relay.host:localhost}")
    private String relayHost;

    @Value("${broker.relay.port:61613}")
    private int relayPort;

    @Value("${broker.relay.login:guest}")
    private String relayLogin;

    @Value("${broker.relay.passcode:guest}")
    private String relayPasscode;

    @Value("${broker.relay.virtual-host:/}")
    private String relayVirtualHost;

    public WebSocketConfig(JwtTokenProvider jwtTokenProvider,
                           ConversationAccessService conversationAccessService) {
        this.jwtTokenProvider = jwtTokenProvider;
        this.conversationAccessService = conversationAccessService;
    }

    @Override
    public void registerStompEndpoints(StompEndpointRegistry registry) {
        registry.addEndpoint("/ws")
                .setAllowedOriginPatterns(allowedOrigins)
                .withSockJS();
    }

    @Override
    public void configureMessageBroker(MessageBrokerRegistry registry) {
        if (brokerRelayEnabled) {
            registry.enableStompBrokerRelay("/topic", "/queue")
                    .setRelayHost(relayHost)
                    .setRelayPort(relayPort)
                    .setClientLogin(relayLogin)
                    .setClientPasscode(relayPasscode)
                    .setVirtualHost(relayVirtualHost)
                    .setSystemLogin(relayLogin)
                    .setSystemPasscode(relayPasscode);
            logger.info("STOMP broker relay enabled: {}:{}", relayHost, relayPort);
        } else {
            registry.enableSimpleBroker("/topic", "/queue");
            logger.info("STOMP simple broker enabled (single-instance mode)");
        }

        registry.setApplicationDestinationPrefixes("/app");
        registry.setUserDestinationPrefix("/user");
    }

    @Override
    public void configureClientInboundChannel(ChannelRegistration registration) {
        registration.interceptors(new ChannelInterceptor() {
            @Override
            public Message<?> preSend(@NonNull Message<?> message, @NonNull MessageChannel channel) {
                StompHeaderAccessor accessor =
                        MessageHeaderAccessor.getAccessor(message, StompHeaderAccessor.class);

                if (accessor == null) {
                    return message;
                }

                StompCommand command = accessor.getCommand();

                if (StompCommand.CONNECT.equals(command)) {
                    String authorizationHeader = accessor.getFirstNativeHeader("Authorization");
                    String userId = jwtTokenProvider.getUserIdFromToken(authorizationHeader);

                    if (userId == null || userId.isBlank()) {
                        logger.warn("Invalid or missing JWT token for STOMP CONNECT - closing session");
                        throw new MessagingException("Unauthorized: invalid or missing JWT token");
                    }

                    accessor.setUser(new UserPrincipal(userId));
                    logger.debug("Set user {} on STOMP CONNECT session {}", userId, accessor.getSessionId());
                    return message;
                }

                if (StompCommand.SUBSCRIBE.equals(command)) {
                    String userId = currentUserId(accessor);
                    if (userId == null) {
                        logger.warn("Reject SUBSCRIBE without authenticated user");
                        return null;
                    }
                    String destination = accessor.getDestination();
                    if (!canSubscribe(userId, destination)) {
                        logger.warn("User {} bị từ chối SUBSCRIBE {}", userId, destination);
                        return null;
                    }
                    return message;
                }

                if (StompCommand.SEND.equals(command)) {
                    String userId = currentUserId(accessor);
                    if (userId == null) {
                        logger.warn("Reject SEND without authenticated user");
                        return null;
                    }
                    String conversationId = extractConversationId(message.getPayload());
                    if (conversationId != null && !conversationAccessService.isMember(userId, conversationId)) {
                        logger.warn("User {} bị từ chối SEND tới conversation {}", userId, conversationId);
                        return null;
                    }
                    return message;
                }

                return message;
            }
        });
    }

    private String currentUserId(StompHeaderAccessor accessor) {
        Principal principal = accessor.getUser();
        return principal != null ? principal.getName() : null;
    }

    private boolean canSubscribe(String userId, String destination) {
        if (destination == null || destination.isBlank()) {
            return false;
        }
        if (destination.startsWith("/user/")) {
            return true;
        }
        if ("/topic/presence-updates".equals(destination)
                || "/topic/new-conversations".equals(destination)) {
            return true;
        }

        Matcher conversationMatcher = CONVERSATION_TOPIC.matcher(destination);
        if (conversationMatcher.matches()) {
            return conversationAccessService.isMember(userId, conversationMatcher.group(1));
        }

        Matcher userTopicMatcher = USER_TOPIC.matcher(destination);
        if (userTopicMatcher.matches()) {
            return userId.equals(userTopicMatcher.group(1));
        }

        if (destination.startsWith("/topic/")) {
            return false;
        }
        return true;
    }

    private String extractConversationId(Object payload) {
        if (!(payload instanceof byte[] bytes) || bytes.length == 0) {
            return null;
        }
        try {
            JsonNode root = OBJECT_MAPPER.readTree(new String(bytes, StandardCharsets.UTF_8));
            JsonNode node = root.get("conversation_id");
            if (node == null) {
                node = root.get("conversationId");
            }
            if (node == null || node.isNull()) {
                return null;
            }
            String value = node.asText();
            return value != null && !value.isBlank() ? value : null;
        } catch (Exception ex) {
            return null;
        }
    }
}
