package chatapp.realtimeservice.controller;

import chatapp.realtimeservice.dto.ApiResponse;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.Set;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.messaging.simp.SimpMessagingTemplate;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/internal/friends")
public class FriendNotificationController {
    private static final Set<String> EVENT_TYPES = Set.of(
            "friend_request_created", "friend_request_accepted", "friend_request_rejected",
            "friend_request_cancelled", "friend_removed");

    private final SimpMessagingTemplate messagingTemplate;

    @Value("${app.internal-api-key:}")
    private String internalApiKey;

    public FriendNotificationController(SimpMessagingTemplate messagingTemplate) {
        this.messagingTemplate = messagingTemplate;
    }

    public record FriendEvent(
            String type,
            @JsonProperty("sender_id") String senderId,
            @JsonProperty("receiver_id") String receiverId,
            @JsonProperty("request_id") String requestId) {}

    @PostMapping("/notify")
    public ResponseEntity<ApiResponse<Void>> notifyFriendEvent(
            @RequestBody FriendEvent event,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {
        if (internalApiKey == null || internalApiKey.isBlank() || !internalApiKey.equals(apiKey)) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Invalid internal API key"));
        }
        if (event.type() == null || !EVENT_TYPES.contains(event.type())
                || event.senderId() == null || event.senderId().isBlank()
                || event.receiverId() == null || event.receiverId().isBlank()
                || (!"friend_removed".equals(event.type()) && (event.requestId() == null || event.requestId().isBlank()))) {
            return ResponseEntity.badRequest().body(ApiResponse.error("Invalid friendship event"));
        }
        messagingTemplate.convertAndSendToUser(event.senderId(), "/queue/friends", event);
        if (!event.senderId().equals(event.receiverId())) {
            messagingTemplate.convertAndSendToUser(event.receiverId(), "/queue/friends", event);
        }
        return ResponseEntity.ok(ApiResponse.ok(null, "Friendship notification sent"));
    }
}
