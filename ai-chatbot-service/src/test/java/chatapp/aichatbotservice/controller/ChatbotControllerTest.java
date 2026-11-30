package chatapp.aichatbotservice.controller;

import chatapp.aichatbotservice.config.UserContext;
import chatapp.aichatbotservice.dto.ApiResponse;
import chatapp.aichatbotservice.dto.CreateConversationRequest;
import chatapp.aichatbotservice.entity.ChatbotConversation;
import chatapp.aichatbotservice.service.ChatbotService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ChatbotControllerTest {

    private ChatbotService chatbotService;
    private ChatbotController controller;

    @BeforeEach
    void setUp() {
        chatbotService = mock(ChatbotService.class);
        controller = new ChatbotController(chatbotService);
        UserContext.clear();
    }

    @AfterEach
    void tearDown() {
        UserContext.clear();
    }

    @Test
    void listConversationsReturns401WhenUnauthenticated() {
        ResponseEntity<ApiResponse<List<ChatbotConversation>>> response = controller.listConversations();
        assertEquals(HttpStatus.UNAUTHORIZED, response.getStatusCode());
        verifyNoInteractions(chatbotService);
    }

    @Test
    void listConversationsReturns200WhenAuthenticated() {
        UserContext.setUserId("user-123");
        ChatbotConversation conv = new ChatbotConversation();
        conv.setId("c1");
        conv.setUserId("user-123");
        conv.setTitle("Hỏi đáp Java");
        when(chatbotService.listConversations("user-123")).thenReturn(List.of(conv));

        ResponseEntity<ApiResponse<List<ChatbotConversation>>> response = controller.listConversations();
        assertEquals(HttpStatus.OK, response.getStatusCode());
        assertNotNull(response.getBody());
        assertEquals(1, response.getBody().getData().size());
    }

    @Test
    void createConversationReturns201Created() {
        UserContext.setUserId("user-123");
        ChatbotConversation conv = new ChatbotConversation();
        conv.setId("c2");
        conv.setTitle("New Chat");
        when(chatbotService.createConversation("user-123", "New Chat")).thenReturn(conv);

        CreateConversationRequest req = new CreateConversationRequest();
        req.setTitle("New Chat");

        ResponseEntity<ApiResponse<ChatbotConversation>> response = controller.createConversation(req);
        assertEquals(HttpStatus.CREATED, response.getStatusCode());
        assertEquals("c2", response.getBody().getData().getId());
    }

    @Test
    void getConversationReturns404WhenNotFound() {
        UserContext.setUserId("user-123");
        when(chatbotService.getConversation("user-123", "missing-id"))
                .thenThrow(new IllegalArgumentException("Conversation not found"));

        ResponseEntity<ApiResponse<ChatbotConversation>> response = controller.getConversation("missing-id");
        assertEquals(HttpStatus.NOT_FOUND, response.getStatusCode());
    }
}
