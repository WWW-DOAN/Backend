package chatapp.realtimeservice.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.*;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.messaging.simp.SimpMessagingTemplate;
import org.springframework.test.util.ReflectionTestUtils;

class FriendNotificationControllerTest {
    private SimpMessagingTemplate messaging;
    private FriendNotificationController controller;

    private final FriendNotificationController.FriendEvent event = new FriendNotificationController.FriendEvent(
            "friend_request_created", "sender", "receiver", "request");

    @BeforeEach
    void setUp() {
        messaging = mock(SimpMessagingTemplate.class);
        controller = new FriendNotificationController(messaging);
        ReflectionTestUtils.setField(controller, "internalApiKey", "test-key");
    }

    @Test
    void sendsOnlyToTheTwoAffectedUsers() {
        assertEquals(HttpStatus.OK, controller.notifyFriendEvent(event, "test-key").getStatusCode());
        verify(messaging).convertAndSendToUser("sender", "/queue/friends", event);
        verify(messaging).convertAndSendToUser("receiver", "/queue/friends", event);
        verifyNoMoreInteractions(messaging);
    }

    @Test
    void rejectsMissingOrInvalidInternalKey() {
        assertEquals(HttpStatus.UNAUTHORIZED, controller.notifyFriendEvent(event, null).getStatusCode());
        assertEquals(HttpStatus.UNAUTHORIZED, controller.notifyFriendEvent(event, "wrong-key").getStatusCode());
        verifyNoInteractions(messaging);
    }

    @Test
    void rejectsAnUnconfiguredInternalKey() {
        ReflectionTestUtils.setField(controller, "internalApiKey", "");
        assertEquals(HttpStatus.UNAUTHORIZED, controller.notifyFriendEvent(event, "").getStatusCode());
        verifyNoInteractions(messaging);
    }

    @Test
    void rejectsInvalidEventsWithoutBroadcasting() {
        for (var invalid : java.util.List.of(
                new FriendNotificationController.FriendEvent("unknown", "sender", "receiver", "request"),
                new FriendNotificationController.FriendEvent("friend_request_created", "sender", "", "request"),
                new FriendNotificationController.FriendEvent("friend_request_created", "sender", "receiver", null))) {
            assertEquals(HttpStatus.BAD_REQUEST, controller.notifyFriendEvent(invalid, "test-key").getStatusCode());
        }
        verifyNoInteractions(messaging);
    }

    @Test
    void friendRemovalDoesNotRequireARequestId() {
        var removal = new FriendNotificationController.FriendEvent("friend_removed", "sender", "receiver", null);
        assertEquals(HttpStatus.OK, controller.notifyFriendEvent(removal, "test-key").getStatusCode());
    }
}
