package chatapp.aichatbotservice.dto;

public record GroupAssistantResponse(
    boolean success,
    String reply,
    String actionType
) {}
