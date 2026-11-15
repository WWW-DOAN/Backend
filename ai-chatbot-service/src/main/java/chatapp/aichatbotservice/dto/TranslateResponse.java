package chatapp.aichatbotservice.dto;

public record TranslateResponse(
    boolean success,
    String originalText,
    String translatedText,
    String detectedLanguage,
    String targetLanguage
) {}
