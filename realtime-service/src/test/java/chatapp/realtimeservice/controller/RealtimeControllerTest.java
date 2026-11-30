package chatapp.realtimeservice.controller;

import chatapp.realtimeservice.dto.ApiResponse;
import chatapp.realtimeservice.dto.CallNotificationRequest;
import chatapp.realtimeservice.dto.HealthCheckResponse;
import chatapp.realtimeservice.dto.MessageNotificationRequest;
import chatapp.realtimeservice.service.MessageBroadcastService;
import chatapp.realtimeservice.service.PresenceRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

class RealtimeControllerTest {

    private MessageBroadcastService messageBroadcastService;
    private PresenceRepository presenceRepository;
    private RealtimeController controller;

    @BeforeEach
    void setUp() {
        messageBroadcastService = mock(MessageBroadcastService.class);
        presenceRepository = mock(PresenceRepository.class);
        controller = new RealtimeController(messageBroadcastService, presenceRepository);
        ReflectionTestUtils.setField(controller, "internalApiKey", "test-secret-key");
        ReflectionTestUtils.setField(controller, "appVersion", "1.0.0");
    }

    private MessageNotificationRequest sampleMessageRequest(String content) {
        return new MessageNotificationRequest(
                "msg-1", "conv-1", "u1", "u2", List.of("u2"),
                content, "TEXT", "2026-11-30T10:00:00Z", "Alice",
                List.of(), null, null
        );
    }

    @Test
    void healthReturnsUpStatus() {
        ResponseEntity<HealthCheckResponse> response = controller.health();
        assertEquals(HttpStatus.OK, response.getStatusCode());
        assertNotNull(response.getBody());
        assertEquals("up", response.getBody().status());
        assertEquals("realtime-service", response.getBody().service());
    }

    @Test
    void notifyMessageReceivedReturns401WhenApiKeyInvalid() {
        ResponseEntity<ApiResponse<Void>> response = controller.notifyMessageReceived(
                sampleMessageRequest("hi"), "wrong-key"
        );
        assertEquals(HttpStatus.UNAUTHORIZED, response.getStatusCode());
        verifyNoInteractions(messageBroadcastService);
    }

    @Test
    void notifyMessageReceivedReturns200WhenValidAndServiceSucceeds() {
        when(messageBroadcastService.notifyMessageReceived(any())).thenReturn(ApiResponse.ok(null, "OK"));

        ResponseEntity<ApiResponse<Void>> response = controller.notifyMessageReceived(
                sampleMessageRequest("hi"), "test-secret-key"
        );
        assertEquals(HttpStatus.OK, response.getStatusCode());
        assertTrue(response.getBody().success());
    }

    @Test
    void notifyMessageReceivedReturns400WhenServiceFails() {
        when(messageBroadcastService.notifyMessageReceived(any())).thenReturn(ApiResponse.error("Empty message"));

        ResponseEntity<ApiResponse<Void>> response = controller.notifyMessageReceived(
                sampleMessageRequest(""), "test-secret-key"
        );
        assertEquals(HttpStatus.BAD_REQUEST, response.getStatusCode());
        assertFalse(response.getBody().success());
    }

    @Test
    void notifyGroupCallStartedReturns401WithoutValidKey() {
        CallNotificationRequest req = new CallNotificationRequest(
                "call-1", "conv-1", "u1", "VIDEO", "incoming_group_call", "Alice", null, List.of("u1", "u2")
        );
        ResponseEntity<ApiResponse<Void>> response = controller.notifyCallStarted(req, null);
        assertEquals(HttpStatus.UNAUTHORIZED, response.getStatusCode());
        verifyNoInteractions(messageBroadcastService);
    }
}
