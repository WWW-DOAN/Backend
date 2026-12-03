package chatapp.realtimeservice.service;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

class ConversationCallAccessTest {
    @Test
    void eachSignalChecksCurrentBlockStateAndLookupFailuresDenyAccess() throws Exception {
        AtomicInteger status = new AtomicInteger(200);
        AtomicInteger lookups = new AtomicInteger();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/conversations/direct/calls/access/user", exchange -> {
            lookups.incrementAndGet();
            int response = "test-key".equals(exchange.getRequestHeaders().getFirst("x-internal-api-key"))
                    ? status.get() : 401;
            exchange.sendResponseHeaders(response, -1);
            exchange.close();
        });
        server.start();
        try {
            String url = "http://127.0.0.1:" + server.getAddress().getPort();
            ConversationAccessService access = new ConversationAccessService(url, "test-key");
            assertTrue(access.canSignalCall("user", "direct"));
            status.set(403);
            assertFalse(access.canSignalCall("user", "direct"));
            status.set(200);
            assertTrue(access.canSignalCall("user", "direct"));
            status.set(503);
            assertFalse(access.canSignalCall("user", "direct"));
            assertEquals(4, lookups.get());
            assertFalse(new ConversationAccessService(url, "").canSignalCall("user", "direct"));
            assertFalse(access.canSignalCall("user", null));
            assertEquals(4, lookups.get());
        } finally {
            server.stop(0);
        }
    }
}
