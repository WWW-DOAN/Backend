package chatapp.aichatbotservice.dto;

import chatapp.aichatbotservice.entity.ChatbotMessage;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class SendMessageResponse {
    private ChatbotMessage userMessage;
    private ChatbotMessage assistantMessage;
}
