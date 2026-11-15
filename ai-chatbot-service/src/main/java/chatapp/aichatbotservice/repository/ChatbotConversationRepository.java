package chatapp.aichatbotservice.repository;

import chatapp.aichatbotservice.entity.ChatbotConversation;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Optional;

@Repository
public interface ChatbotConversationRepository extends JpaRepository<ChatbotConversation, String> {
    List<ChatbotConversation> findByUserIdOrderByUpdatedAtDesc(String userId);
    Optional<ChatbotConversation> findByIdAndUserId(String id, String userId);
}
