package chatapp.realtimeservice.controller;

import chatapp.realtimeservice.dto.ApiResponse;
import chatapp.realtimeservice.dto.CallNotificationRequest;
import chatapp.realtimeservice.dto.GroupCallNotificationRequest;
import chatapp.realtimeservice.dto.ConversationCreatedRequest;
import chatapp.realtimeservice.dto.HealthCheckResponse;
import chatapp.realtimeservice.dto.MessageDeletedRequest;
import chatapp.realtimeservice.dto.MessageNotificationRequest;
import chatapp.realtimeservice.dto.NewConversationRequest;
import chatapp.realtimeservice.dto.ReactionRequest;
import chatapp.realtimeservice.dto.SystemEventRequest;
import chatapp.realtimeservice.service.MessageBroadcastService;
import chatapp.realtimeservice.service.PresenceRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1")
public class RealtimeController {
    private static final Logger logger = LoggerFactory.getLogger(RealtimeController.class);

    private final MessageBroadcastService messageBroadcastService;
    private final PresenceRepository presenceRepository;

    @Value("${app.version:1.0.0}")
    private String appVersion;

    @Value("${app.internal-api-key:}")
    private String internalApiKey;

    public RealtimeController(MessageBroadcastService messageBroadcastService, 
                             PresenceRepository presenceRepository) {
        this.messageBroadcastService = messageBroadcastService;
        this.presenceRepository = presenceRepository;
    }

    @GetMapping("/health")
    public ResponseEntity<HealthCheckResponse> health() {
        logger.debug("Health check request received");
        HealthCheckResponse response = new HealthCheckResponse(
                "up",
                "realtime-service",
                System.currentTimeMillis(),
                appVersion
        );
        return ResponseEntity.ok(response);
    }

    @PostMapping("/internal/messages/notify")
    public ResponseEntity<ApiResponse<Void>> notifyMessageReceived(
            @RequestBody MessageNotificationRequest notification,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {
        
        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal message notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing message notification for user: {}", notification.receiverId());
        ApiResponse<Void> response = messageBroadcastService.notifyMessageReceived(notification);
        
        return response.success() 
                ? ResponseEntity.ok(response)
                : ResponseEntity.status(HttpStatus.BAD_REQUEST).body(response);
    }

    @PostMapping("/internal/events/system")
    public ResponseEntity<ApiResponse<Void>> notifySystemEvent(
            @RequestBody SystemEventRequest event,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal system event attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing system event: {} in conversation {}", event.systemEventType(), event.conversationId());

        try {
            messageBroadcastService.broadcastSystemEvent(
                    event.conversationId(),
                    event.messageId(),
                    event.senderId(),
                    event.systemEventType(),
                    event.metadata(),
                    event.createdAt()
            );
            return ResponseEntity.ok(ApiResponse.ok(null, "System event broadcast successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast system event: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast system event: " + ex.getMessage()));
        }
    }

    @PostMapping("/internal/messages/delete")
    public ResponseEntity<ApiResponse<Void>> notifyMessageDeleted(
            @RequestBody MessageDeletedRequest request,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal message delete notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing message delete notification: message {} in conversation {}",
                request.messageId(), request.conversationId());

        try {
            messageBroadcastService.broadcastMessageDelete(
                    request.conversationId(),
                    request.senderId(),
                    request.messageId()
            );
            return ResponseEntity.ok(ApiResponse.ok(null, "Message delete broadcast successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast message delete: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast message delete: " + ex.getMessage()));
        }
    }
    @PostMapping("/internal/messages/reactions/add")
    public ResponseEntity<ApiResponse<Void>> notifyReactionAdded(
            @RequestBody ReactionRequest request,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal reaction added notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing reaction added: {} on message {} in conv {} by {}",
                request.emoji(), request.messageId(), request.conversationId(), request.userId());

        try {
            messageBroadcastService.broadcastReactionAdded(
                    request.conversationId(),
                    request.userId(),
                    request.messageId(),
                    request.emoji()
            );
            return ResponseEntity.ok(ApiResponse.ok(null, "Reaction added broadcast successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast reaction added: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast reaction added: " + ex.getMessage()));
        }
    }

    @PostMapping("/internal/messages/reactions/remove")
    public ResponseEntity<ApiResponse<Void>> notifyReactionRemoved(
            @RequestBody ReactionRequest request,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal reaction removed notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing reaction removed: {} on message {} in conv {} by {}",
                request.emoji(), request.messageId(), request.conversationId(), request.userId());

        try {
            messageBroadcastService.broadcastReactionRemoved(
                    request.conversationId(),
                    request.userId(),
                    request.messageId(),
                    request.emoji()
            );
            return ResponseEntity.ok(ApiResponse.ok(null, "Reaction removed broadcast successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast reaction removed: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast reaction removed: " + ex.getMessage()));
        }
    }

    @PostMapping("/internal/conversations/created")
    public ResponseEntity<ApiResponse<Void>> notifyConversationCreated(
            @RequestBody ConversationCreatedRequest conversation,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal conversation created attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        try {
            messageBroadcastService.notifyConversationCreated(conversation);
            return ResponseEntity.ok(ApiResponse.ok(null, "Conversation notification sent successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast conversation created: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast conversation created: " + ex.getMessage()));
        }
    }

    @GetMapping("/internal/users/online")
    public ResponseEntity<ApiResponse<Boolean>> isUserOnline(
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey,
            @RequestHeader(value = "user-id") String userId) {
        
        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized online status check attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        boolean online = presenceRepository.isUserOnline(userId);
        logger.debug("Online status check for user {}: {}", userId, online);
        return ResponseEntity.ok(ApiResponse.ok(online, "User online status"));
    }

    @GetMapping("/internal/stats/online-users")
    public ResponseEntity<ApiResponse<Integer>> getOnlineUserCount(
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {
        
        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized stats request attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        int count = presenceRepository.getOnlineUserCount();
        logger.debug("Total online users: {}", count);
        return ResponseEntity.ok(ApiResponse.ok(count, "Online user count"));
    }

    @PostMapping("/internal/conversations/notify")
    public ResponseEntity<ApiResponse<Void>> notifyNewConversation(
            @RequestBody NewConversationRequest request,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal new conversation notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing new conversation notification: {} type={}", request.conversationId(), request.type());

        try {
            messageBroadcastService.broadcastNewConversation(request);
            return ResponseEntity.ok(ApiResponse.ok(null, "New conversation notification sent successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast new conversation notification: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast new conversation: " + ex.getMessage()));
        }
    }

    @PostMapping("/internal/calls/notify")
    public ResponseEntity<ApiResponse<Void>> notifyCallStarted(
            @RequestBody CallNotificationRequest request,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal call notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing call notification: {} in conv {} by {} (type: {})",
                request.callId(), request.conversationId(), request.startedBy(), request.type());

        try {
            messageBroadcastService.broadcastCallNotification(
                    request.conversationId(),
                    request.callId(),
                    request.startedBy(),
                    request.type(),
                    request.eventType(),
                    request.callerName(),
                    request.callerAvatarUrl(),
                    request.memberIds()
            );
            return ResponseEntity.ok(ApiResponse.ok(null, "Call notification broadcast successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast call notification: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast call notification: " + ex.getMessage()));
        }
    }

    @PostMapping("/internal/calls/group/notify")
    public ResponseEntity<ApiResponse<Void>> notifyGroupCallStarted(
            @RequestBody GroupCallNotificationRequest request,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal group call notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        logger.info("Processing group call notification: session {} in conv {} by {} (type: {})",
                request.sessionId(), request.conversationId(), request.startedBy(), request.callType());

        try {
            messageBroadcastService.broadcastGroupCallNotification(
                    request.conversationId(),
                    request.sessionId(),
                    request.sfuRoomId(),
                    request.startedBy(),
                    request.hostId(),
                    request.callType(),
                    request.callerName(),
                    request.callerAvatarUrl(),
                    request.memberIds()
            );
            return ResponseEntity.ok(ApiResponse.ok(null, "Group call notification broadcast successfully"));
        } catch (Exception ex) {
            logger.error("Failed to broadcast group call notification: {}", ex.getMessage(), ex);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Failed to broadcast group call notification: " + ex.getMessage()));
        }
    }

    @PostMapping("/internal/typing/notify")
    public ResponseEntity<ApiResponse<Void>> notifyTyping(
            @RequestBody java.util.Map<String, Object> req,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {

        if (isInternalApiKeyInvalid(apiKey)) {
            logger.warn("Unauthorized internal typing notification attempt");
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body(ApiResponse.error("Invalid internal API key"));
        }

        String conversationId = (String) req.get("conversation_id");
        String userId = (String) req.get("user_id");
        String displayName = (String) req.get("display_name");
        Boolean typing = req.get("typing") instanceof Boolean ? (Boolean) req.get("typing") : true;

        if (conversationId != null && userId != null) {
            if (Boolean.TRUE.equals(typing)) {
                messageBroadcastService.broadcastTyping(conversationId, userId, displayName != null ? displayName : "Thành viên");
            } else {
                messageBroadcastService.broadcastStopTyping(conversationId, userId, displayName != null ? displayName : "Thành viên");
            }
        }
        return ResponseEntity.ok(ApiResponse.ok(null, "Typing broadcast successfully"));
    }

    private boolean isInternalApiKeyInvalid(String apiKey) {
        if (internalApiKey == null || internalApiKey.isBlank()) {
            return false;
        }
        return !internalApiKey.equals(apiKey);
    }
}

