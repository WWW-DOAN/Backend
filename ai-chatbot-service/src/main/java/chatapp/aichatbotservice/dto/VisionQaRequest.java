package chatapp.aichatbotservice.dto;

public record VisionQaRequest(
    String imageUrl,
    String imageBase64,
    String mimeType,
    String prompt
) {}
