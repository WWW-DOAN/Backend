package chatapp.aichatbotservice.repository;

import chatapp.aichatbotservice.entity.ChatbotMessage;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.stereotype.Repository;

import java.util.List;

@Repository
public interface ChatbotMessageRepository extends JpaRepository<ChatbotMessage, String> {
    List<ChatbotMessage> findByConversationIdOrderByCreatedAtAsc(String conversationId);
    long countByConversationId(String conversationId);
    void deleteByConversationId(String conversationId);
}
