package chatapp.realtimeservice.dto;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

public record CallNotificationRequest(
    @JsonProperty("call_id") String callId,
    @JsonProperty("conversation_id") String conversationId,
    @JsonProperty("started_by") String startedBy,
    String type,
    @JsonProperty("event_type") String eventType,
    @JsonProperty("caller_name") String callerName,
    @JsonProperty("caller_avatar_url") String callerAvatarUrl,
    @JsonProperty("member_ids") List<String> memberIds
) {
}
