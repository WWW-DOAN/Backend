package chatapp.aichatbotservice.dto;

import java.util.List;

public record GroupAssistantRequest(
    String conversationId,
    String senderId,
    String senderName,
    String prompt,
    List<GroupMessageContext> recentMessages
) {
    public record GroupMessageContext(
        String senderName,
        String content,
        String createdAt
    ) {}
}
