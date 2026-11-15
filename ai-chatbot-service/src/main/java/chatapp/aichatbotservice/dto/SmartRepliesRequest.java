package chatapp.aichatbotservice.dto;

import java.util.List;

public record SmartRepliesRequest(
    List<MessageItem> recentMessages,
    String language
) {
    public record MessageItem(String senderName, String content, Boolean isOwn) {}
}
