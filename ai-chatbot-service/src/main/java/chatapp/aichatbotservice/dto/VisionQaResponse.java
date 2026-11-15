package chatapp.aichatbotservice.dto;

public record VisionQaResponse(
    boolean success,
    String answer,
    String actionType
) {}
