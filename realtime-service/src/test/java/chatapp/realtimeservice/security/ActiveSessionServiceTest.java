package chatapp.realtimeservice.security;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.*;

class ActiveSessionServiceTest {
    @Test
    void checksTheAuthServiceAndRejectsRevokedOrUnavailableSessions() throws Exception {
        AtomicInteger status = new AtomicInteger(200);
        AtomicReference<String> authorization = new AtomicReference<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/auth/session", exchange -> {
            authorization.set(exchange.getRequestHeaders().getFirst("Authorization"));
            exchange.sendResponseHeaders(status.get(), -1);
            exchange.close();
        });
        server.start();
        try {
            ActiveSessionService service = new ActiveSessionService("http://127.0.0.1:" + server.getAddress().getPort());
            assertTrue(service.isActive("current-token"));
            assertEquals("Bearer current-token", authorization.get());
            status.set(401);
            assertFalse(service.isActive("old-token"));
            status.set(503);
            assertFalse(service.isActive("current-token"));
        } finally {
            server.stop(0);
        }
    }
}
