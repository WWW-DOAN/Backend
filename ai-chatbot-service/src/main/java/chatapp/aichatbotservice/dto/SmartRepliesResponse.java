package chatapp.aichatbotservice.dto;

import java.util.List;

public record SmartRepliesResponse(
    boolean success,
    List<String> suggestions
) {}
