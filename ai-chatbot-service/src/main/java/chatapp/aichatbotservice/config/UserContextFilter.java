package chatapp.aichatbotservice.config;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;
import jakarta.servlet.*;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class UserContextFilter implements Filter {

    @Value("${jwt.secret:ktpm-chatweb-jwt-secret-key-2024}")
    private String jwtSecret;

    @Override
    public void doFilter(ServletRequest request, ServletResponse response, FilterChain chain)
            throws IOException, ServletException {
        HttpServletRequest httpRequest = (HttpServletRequest) request;

        try {
            String userId = httpRequest.getHeader("x-user-id");

            if ((userId == null || userId.isBlank()) && httpRequest.getHeader("Authorization") != null) {
                String authHeader = httpRequest.getHeader("Authorization");
                if (authHeader.startsWith("Bearer ")) {
                    String token = authHeader.substring(7);
                    try {
                        byte[] keyBytes = jwtSecret.getBytes(StandardCharsets.UTF_8);
                        Claims claims = Jwts.parser()
                                .verifyWith(Keys.hmacShaKeyFor(keyBytes))
                                .build()
                                .parseSignedClaims(token)
                                .getPayload();
                        userId = claims.getSubject();
                        if (userId == null) {
                            userId = (String) claims.get("id");
                        }
                    } catch (Exception ignored) {
                    }
                }
            }

            if (userId != null && !userId.isBlank()) {
                UserContext.setUserId(userId);
                httpRequest.setAttribute("userId", userId);
            }

            chain.doFilter(request, response);
        } finally {
            UserContext.clear();
        }
    }
}
