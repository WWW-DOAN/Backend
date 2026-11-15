package chatapp.aichatbotservice.controller;

import chatapp.aichatbotservice.config.UserContext;
import chatapp.aichatbotservice.dto.ApiResponse;
import chatapp.aichatbotservice.dto.CreateConversationRequest;
import chatapp.aichatbotservice.dto.SendMessageRequest;
import chatapp.aichatbotservice.dto.SendMessageResponse;
import chatapp.aichatbotservice.entity.ChatbotConversation;
import chatapp.aichatbotservice.entity.ChatbotMessage;
import chatapp.aichatbotservice.service.ChatbotService;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/chatbot")
@RequiredArgsConstructor
public class ChatbotController {

    private final ChatbotService chatbotService;

    private String requireUserId() {
        String userId = UserContext.getUserId();
        if (userId == null || userId.isBlank()) {
            throw new IllegalStateException("Unauthorized");
        }
        return userId;
    }

    @GetMapping("/conversations")
    public ResponseEntity<ApiResponse<List<ChatbotConversation>>> listConversations() {
        try {
            String userId = requireUserId();
            List<ChatbotConversation> list = chatbotService.listConversations(userId);
            return ResponseEntity.ok(ApiResponse.ok(list));
        } catch (IllegalStateException e) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Unauthorized"));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(ApiResponse.error(e.getMessage()));
        }
    }

    @PostMapping("/conversations")
    public ResponseEntity<ApiResponse<ChatbotConversation>> createConversation(
            @RequestBody(required = false) CreateConversationRequest req) {
        try {
            String userId = requireUserId();
            String title = (req != null) ? req.getTitle() : null;
            ChatbotConversation conversation = chatbotService.createConversation(userId, title);
            return ResponseEntity.status(HttpStatus.CREATED).body(ApiResponse.ok(conversation));
        } catch (IllegalStateException e) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Unauthorized"));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(ApiResponse.error(e.getMessage()));
        }
    }

    @GetMapping("/conversations/{conversationId}")
    public ResponseEntity<ApiResponse<ChatbotConversation>> getConversation(
            @PathVariable String conversationId) {
        try {
            String userId = requireUserId();
            ChatbotConversation conv = chatbotService.getConversation(userId, conversationId);
            return ResponseEntity.ok(ApiResponse.ok(conv));
        } catch (IllegalStateException e) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Unauthorized"));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(ApiResponse.error(e.getMessage()));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(ApiResponse.error(e.getMessage()));
        }
    }

    @DeleteMapping("/conversations/{conversationId}")
    public ResponseEntity<ApiResponse<Map<String, Boolean>>> deleteConversation(
            @PathVariable String conversationId) {
        try {
            String userId = requireUserId();
            Map<String, Boolean> result = chatbotService.deleteConversation(userId, conversationId);
            return ResponseEntity.ok(ApiResponse.ok(result));
        } catch (IllegalStateException e) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Unauthorized"));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(ApiResponse.error(e.getMessage()));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(ApiResponse.error(e.getMessage()));
        }
    }

    @GetMapping("/conversations/{conversationId}/messages")
    public ResponseEntity<ApiResponse<List<ChatbotMessage>>> listMessages(
            @PathVariable String conversationId) {
        try {
            String userId = requireUserId();
            List<ChatbotMessage> messages = chatbotService.listMessages(userId, conversationId);
            return ResponseEntity.ok(ApiResponse.ok(messages));
        } catch (IllegalStateException e) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Unauthorized"));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(ApiResponse.error(e.getMessage()));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(ApiResponse.error(e.getMessage()));
        }
    }

    @PostMapping("/conversations/{conversationId}/messages")
    public ResponseEntity<ApiResponse<SendMessageResponse>> sendMessage(
            @PathVariable String conversationId,
            @Valid @RequestBody SendMessageRequest req) {
        try {
            String userId = requireUserId();
            SendMessageResponse response = chatbotService.sendMessage(userId, conversationId, req.getContent());
            return ResponseEntity.ok(ApiResponse.ok(response));
        } catch (IllegalStateException e) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResponse.error("Unauthorized"));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(ApiResponse.error(e.getMessage()));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(ApiResponse.error(e.getMessage()));
        }
    }

    @PostMapping("/group-assistant")
    public ResponseEntity<ApiResponse<chatapp.aichatbotservice.dto.GroupAssistantResponse>> processGroupAssistant(
            @RequestBody chatapp.aichatbotservice.dto.GroupAssistantRequest req) {
        try {
            var response = chatbotService.processGroupAssistant(req);
            return ResponseEntity.ok(ApiResponse.ok(response));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Lỗi xử lý trợ lý nhóm: " + e.getMessage()));
        }
    }

    @PostMapping("/vision-qa")
    public ResponseEntity<ApiResponse<chatapp.aichatbotservice.dto.VisionQaResponse>> processVisionQa(
            @RequestBody chatapp.aichatbotservice.dto.VisionQaRequest req) {
        try {
            var response = chatbotService.processVisionQa(req);
            return ResponseEntity.ok(ApiResponse.ok(response));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Lỗi xử lý hình ảnh: " + e.getMessage()));
        }
    }

    @PostMapping("/smart-replies")
    public ResponseEntity<ApiResponse<chatapp.aichatbotservice.dto.SmartRepliesResponse>> generateSmartReplies(
            @RequestBody chatapp.aichatbotservice.dto.SmartRepliesRequest req) {
        try {
            var response = chatbotService.generateSmartReplies(req);
            return ResponseEntity.ok(ApiResponse.ok(response));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Lỗi sinh gợi ý trả lời: " + e.getMessage()));
        }
    }

    @PostMapping("/translate")
    public ResponseEntity<ApiResponse<chatapp.aichatbotservice.dto.TranslateResponse>> translateMessage(
            @RequestBody chatapp.aichatbotservice.dto.TranslateRequest req) {
        try {
            var response = chatbotService.translateMessage(req);
            return ResponseEntity.ok(ApiResponse.ok(response));
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                    .body(ApiResponse.error("Lỗi dịch tin nhắn: " + e.getMessage()));
        }
    }
}
