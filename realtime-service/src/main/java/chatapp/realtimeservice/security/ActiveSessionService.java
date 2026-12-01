package chatapp.realtimeservice.security;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;

@Service
public class ActiveSessionService {
    private final RestClient restClient;

    public ActiveSessionService(@Value("${auth.service.url:http://auth-service:3001}") String authServiceUrl) {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(3000);
        factory.setReadTimeout(3000);
        this.restClient = RestClient.builder().baseUrl(authServiceUrl).requestFactory(factory).build();
    }

    public boolean isActive(String token) {
        try {
            return restClient.get().uri("/auth/session")
                    .header("Authorization", "Bearer " + token)
                    .retrieve().toBodilessEntity().getStatusCode().is2xxSuccessful();
        } catch (Exception ex) {
            return false;
        }
    }
}
