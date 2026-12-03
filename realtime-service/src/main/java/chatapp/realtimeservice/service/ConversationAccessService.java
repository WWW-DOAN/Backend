package chatapp.realtimeservice.service;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;

import java.util.concurrent.ConcurrentHashMap;

/**
 * Kiểm tra một user có thuộc conversation hay không bằng cách gọi chat-service
 * qua internal API (x-internal-api-key). Kết quả được cache ngắn hạn để tránh
 * gọi HTTP trên mỗi frame STOMP.
 */
@Service
public class ConversationAccessService {
    private static final Logger logger = LoggerFactory.getLogger(ConversationAccessService.class);
    private static final long CACHE_TTL_MS = 30_000;
    private static final int MAX_CACHE_ENTRIES = 10_000;

    private final RestClient restClient;
    private final String internalApiKey;
    private final ConcurrentHashMap<String, Long> memberCache = new ConcurrentHashMap<>();

    public ConversationAccessService(
            @Value("${chat.service.url:http://chat-service:3003}") String chatServiceUrl,
            @Value("${app.internal-api-key:}") String internalApiKey) {
        this.restClient = RestClient.builder().baseUrl(chatServiceUrl).build();
        this.internalApiKey = internalApiKey;
    }

    public boolean isMember(String userId, String conversationId) {
        if (userId == null || userId.isBlank() || conversationId == null || conversationId.isBlank()) {
            return false;
        }
        if (internalApiKey == null || internalApiKey.isBlank()) {
            logger.error("INTERNAL_API_KEY chưa được cấu hình - từ chối kiểm tra quyền hội thoại");
            return false;
        }

        String cacheKey = conversationId + ':' + userId;
        long now = System.currentTimeMillis();
        Long cachedUntil = memberCache.get(cacheKey);
        if (cachedUntil != null && cachedUntil > now) {
            return true;
        }

        try {
            ResponseEntity<Void> response = restClient.get()
                    .uri("/internal/conversations/{conversationId}/members/{userId}", conversationId, userId)
                    .header("x-internal-api-key", internalApiKey)
                    .retrieve()
                    .toBodilessEntity();

            if (response.getStatusCode().is2xxSuccessful()) {
                if (memberCache.size() > MAX_CACHE_ENTRIES) {
                    memberCache.clear();
                }
                memberCache.put(cacheKey, now + CACHE_TTL_MS);
                return true;
            }
            return false;
        } catch (RestClientResponseException ex) {
            int status = ex.getStatusCode().value();
            if (status == 403 || status == 404) {
                return false;
            }
            logger.warn("Không kiểm tra được quyền hội thoại {} (status {}): {}", conversationId, status, ex.getMessage());
            return false;
        } catch (Exception ex) {
            logger.warn("Lỗi gọi chat-service khi kiểm tra quyền hội thoại {}: {}", conversationId, ex.getMessage());
            return false;
        }
    }

    public void evict(String userId, String conversationId) {
        if (userId != null && conversationId != null) {
            memberCache.remove(conversationId + ':' + userId);
        }
    }

    /** Call permissions are never cached so a recent block takes effect immediately. */
    public boolean canSignalCall(String userId, String conversationId) {
        if (userId == null || userId.isBlank() || conversationId == null || conversationId.isBlank()
                || internalApiKey == null || internalApiKey.isBlank()) return false;
        try {
            return restClient.get()
                    .uri("/internal/conversations/{conversationId}/calls/access/{userId}", conversationId, userId)
                    .header("x-internal-api-key", internalApiKey)
                    .retrieve().toBodilessEntity().getStatusCode().is2xxSuccessful();
        } catch (Exception ex) {
            logger.debug("Call signal denied for user {} in conversation {}: {}", userId, conversationId, ex.getMessage());
            return false;
        }
    }
}
