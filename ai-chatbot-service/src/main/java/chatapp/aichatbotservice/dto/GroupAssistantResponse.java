package chatapp.aichatbotservice.dto;

public record GroupAssistantResponse(
    boolean success,
    String reply,
    String actionType,
    String actionPayload
) {
    public GroupAssistantResponse(boolean success, String reply, String actionType) {
        this(success, reply, actionType, null);
    }
}
