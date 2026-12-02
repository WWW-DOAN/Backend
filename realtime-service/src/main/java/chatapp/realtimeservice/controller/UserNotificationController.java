package chatapp.realtimeservice.controller;

import chatapp.realtimeservice.dto.ApiResponse;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.messaging.simp.SimpMessagingTemplate;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Fans profile changes (display name, avatar, ...) out to every connected
 * client so open conversations update immediately instead of after a reload.
 */
@RestController
@RequestMapping("/api/v1/internal/users")
public class UserNotificationController {

    private final SimpMessagingTemplate messagingTemplate;

    @Value("${app.internal-api-key:}")
    private String internalApiKey;

    public UserNotificationController(SimpMessagingTemplate messagingTemplate) {
        this.messagingTemplate = messagingTemplate;
    }

    public record UserUpdatedEvent(
            @JsonProperty("user_id") String userId,
            Map<String, Object> changes) {}

    @PostMapping("/notify")
    public ResponseEntity<ApiResponse<Void>> notifyUserUpdated(
            @RequestBody UserUpdatedEvent event,
            @RequestHeader(value = "x-internal-api-key", required = false) String apiKey) {
        if (internalApiKey == null || internalApiKey.isBlank() || !internalApiKey.equals(apiKey)) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Invalid internal API key"));
        }
        if (event.userId() == null || event.userId().isBlank()
                || event.changes() == null || event.changes().isEmpty()) {
            return ResponseEntity.badRequest().body(ApiResponse.error("Invalid user update event"));
        }
        messagingTemplate.convertAndSend("/topic/user-updates", event);
        return ResponseEntity.ok(ApiResponse.ok(null, "User update broadcast"));
    }
}
