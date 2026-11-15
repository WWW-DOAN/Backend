package chatapp.aichatbotservice.dto;

public record TranslateRequest(
    String text,
    String targetLanguage
) {}
