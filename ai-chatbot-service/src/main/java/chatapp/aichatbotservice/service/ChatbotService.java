package chatapp.aichatbotservice.service;

import chatapp.aichatbotservice.dto.*;
import chatapp.aichatbotservice.entity.ChatbotConversation;
import chatapp.aichatbotservice.entity.ChatbotMessage;
import chatapp.aichatbotservice.repository.ChatbotConversationRepository;
import chatapp.aichatbotservice.repository.ChatbotMessageRepository;
import chatapp.aichatbotservice.tool.ChatbotTools;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.messages.Message;
import org.springframework.ai.chat.messages.UserMessage;
import org.springframework.ai.model.Media;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.util.MimeType;
import org.springframework.util.MimeTypeUtils;

import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.util.*;

@Slf4j
@Service
@RequiredArgsConstructor
public class ChatbotService {

    private final ChatbotConversationRepository conversationRepo;
    private final ChatbotMessageRepository messageRepo;
    private final ChatClient chatClient;
    private final ChatbotTools chatbotTools;
    private final ObjectMapper objectMapper = new ObjectMapper()
            .configure(com.fasterxml.jackson.core.json.JsonReadFeature.ALLOW_UNESCAPED_CONTROL_CHARS.mappedFeature(), true);

    public List<ChatbotConversation> listConversations(String userId) {
        return conversationRepo.findByUserIdOrderByUpdatedAtDesc(userId);
    }

    public ChatbotConversation createConversation(String userId, String title) {
        String convTitle = (title != null && !title.isBlank()) ? title : "Cuộc trò chuyện mới";
        ChatbotConversation conversation = ChatbotConversation.builder()
                .id(UUID.randomUUID().toString())
                .userId(userId)
                .title(convTitle)
                .build();
        return conversationRepo.save(conversation);
    }

    public ChatbotConversation getConversation(String userId, String conversationId) {
        return conversationRepo.findByIdAndUserId(conversationId, userId)
                .orElseThrow(() -> new IllegalArgumentException("Không tìm thấy cuộc trò chuyện"));
    }

    @Transactional
    public Map<String, Boolean> deleteConversation(String userId, String conversationId) {
        ChatbotConversation conversation = getConversation(userId, conversationId);
        messageRepo.deleteByConversationId(conversationId);
        conversationRepo.delete(conversation);
        return Map.of("deleted", true);
    }

    public List<ChatbotMessage> listMessages(String userId, String conversationId) {
        getConversation(userId, conversationId);
        return messageRepo.findByConversationIdOrderByCreatedAtAsc(conversationId);
    }

    @Transactional
    public SendMessageResponse sendMessage(String userId, String conversationId, String content) {
        ChatbotConversation conversation = getConversation(userId, conversationId);

        // 1. Lưu tin nhắn của user
        ChatbotMessage userMsg = ChatbotMessage.builder()
                .id(UUID.randomUUID().toString())
                .conversationId(conversationId)
                .role("user")
                .content(content)
                .build();
        userMsg = messageRepo.save(userMsg);

        // 2. Lấy lịch sử hội thoại gần nhất (tối đa 10 tin nhắn trước đó)
        List<ChatbotMessage> history = messageRepo.findByConversationIdOrderByCreatedAtAsc(conversationId);
        List<Message> springAiMessages = new ArrayList<>();

        int startIdx = Math.max(0, history.size() - 11);
        for (int i = startIdx; i < history.size() - 1; i++) {
            ChatbotMessage m = history.get(i);
            if ("user".equalsIgnoreCase(m.getRole())) {
                springAiMessages.add(new UserMessage(m.getContent()));
            } else {
                springAiMessages.add(new AssistantMessage(m.getContent()));
            }
        }
        springAiMessages.add(new UserMessage(content));

        // 3. Gọi Spring AI ChatClient
        String assistantReply;
        try {
            assistantReply = chatClient.prompt()
                    .messages(springAiMessages)
                    .call()
                    .content();

            if (assistantReply == null || assistantReply.isBlank()) {
                assistantReply = "ZAi đã nhận được tin nhắn nhưng chưa thể phản hồi lúc này. Bạn vui lòng thử lại nhé!";
            }
        } catch (Exception ex) {
            log.error("[Spring AI Chatbot] Error communicating with LLM: {}", ex.getMessage(), ex);
            assistantReply = "Xin lỗi bạn, ZAi đang gặp chút sự cố kết nối AI. Vui lòng kiểm tra lại cấu hình hoặc thử lại sau.";
        }

        // Kiểm tra xem công cụ có lưu metadata hành động tương tác nào không (ví dụ switch_tab)
        String actionMetadata = chatbotTools.popLastActionMetadata();

        // 4. Lưu tin nhắn phản hồi của Bot
        ChatbotMessage assistantMsg = ChatbotMessage.builder()
                .id(UUID.randomUUID().toString())
                .conversationId(conversationId)
                .role("assistant")
                .content(assistantReply)
                .metadata(actionMetadata)
                .build();
        assistantMsg = messageRepo.save(assistantMsg);

        // 5. Tự động cập nhật tiêu đề cuộc trò chuyện nếu là tin nhắn đầu tiên
        long count = messageRepo.countByConversationId(conversationId);
        if (count <= 2) {
            String autoTitle = content.length() > 40 ? content.substring(0, 40) + "..." : content;
            conversation.setTitle(autoTitle);
            conversationRepo.save(conversation);
        }

        return SendMessageResponse.builder()
                .userMessage(userMsg)
                .assistantMessage(assistantMsg)
                .build();
    }

    public GroupAssistantResponse processGroupAssistant(GroupAssistantRequest request) {
        String rawPrompt = request.prompt() == null ? "" : request.prompt().trim();
        String senderName = (request.senderName() != null && !request.senderName().isBlank())
                ? request.senderName()
                : "Thành viên";

        // Xóa @ZAi / @Zai / @zai nếu còn sót lại trong prompt
        rawPrompt = rawPrompt.replaceAll("(?i)@zai", "").trim();

        if (rawPrompt.isBlank()) {
            return new GroupAssistantResponse(
                    true,
                    """
                    Chào bạn! Mình là **ZAi** – Trợ lý AI của nhóm. Mình có thể giúp gì cho các bạn hôm nay?
                    
                    👉 Bạn có thể gọi mình bất kỳ lúc nào:
                    * **📋 Tóm tắt đoạn chat:** `@ZAi tóm tắt đoạn chat gần đây`
                    * **📊 Tạo bình chọn:** `@ZAi tạo poll trưa nay ăn gì: Phở bò, Cơm tấm, Bún chả`
                    * **📌 Tổng hợp công việc:** `@ZAi tóm tắt công việc và quyết định`
                    * **💡 Hỏi đáp & Tra cứu:** `@ZAi <câu hỏi của bạn>`
                    * **🛠️ Hỗ trợ nhóm:** Nhắc hẹn, tạo bình chọn, giải thích kỹ thuật hoặc tư vấn ý tưởng.
                    """,
                    "GUIDE",
                    null
            );
        }

        // Tự động nhận diện ý định tạo Poll
        String lowerPrompt = rawPrompt.toLowerCase();
        if (lowerPrompt.contains("tạo poll") || lowerPrompt.contains("tạo bình chọn") || lowerPrompt.contains("lập poll")) {
            String pollGenPrompt = """
                Người dùng yêu cầu trong nhóm chat: "%s"
                Hãy phân tích câu trên và trích xuất:
                1. Câu hỏi bình chọn (question)
                2. Danh sách các lựa chọn (options - ít nhất 2 phương án). Nếu người dùng chưa nêu đủ lựa chọn, hãy tự suy luận 2-4 phương án hợp lý nhất.
                
                Yêu cầu: Trả về DUY NHẤT một JSON hợp lệ dạng:
                {"question": "...", "options": ["...", "..."]}
                Không thêm bất kỳ markdown hay văn bản nào khác.
                """.formatted(rawPrompt);

            try {
                String jsonRaw = chatClient.prompt().user(pollGenPrompt).call().content();
                if (jsonRaw != null) {
                    String clean = jsonRaw.replaceAll("(?s)^```[a-zA-Z]*\\s*", "").replaceAll("```$", "").trim();
                    var map = objectMapper.readValue(clean, new TypeReference<Map<String, Object>>() {});
                    String q = (String) map.get("question");
                    List<String> opts = (List<String>) map.get("options");
                    if (q != null && opts != null && opts.size() >= 2) {
                        String payload = objectMapper.writeValueAsString(Map.of(
                                "type", "CREATE_POLL",
                                "question", q,
                                "options", opts
                        ));
                        String botReply = String.format("""
                            📊 **ZAi đã chuẩn bị cuộc bình chọn:**
                            
                            **Câu hỏi:** %s
                            %s
                            
                            *(Bấm nút **🚀 Tạo bình chọn này** ngay bên dưới để đưa lên bảng tin nhóm)*
                            """, q, String.join("\n", opts.stream().map(o -> "- " + o).toList()));

                        return new GroupAssistantResponse(true, botReply, "POLL_PROPOSAL", payload);
                    }
                }
            } catch (Exception ex) {
                log.warn("[GroupAssistant Poll Action] Parse failed, falling back: {}", ex.getMessage());
            }
        }

        boolean isSummary = isSummaryRequest(rawPrompt);
        String actionType = isSummary ? "SUMMARY" : "ANSWER";

        StringBuilder contextBuilder = new StringBuilder();
        if (request.recentMessages() != null && !request.recentMessages().isEmpty()) {
            for (var msg : request.recentMessages()) {
                if (msg != null && msg.content() != null && !msg.content().isBlank()) {
                    String timeStr = msg.createdAt() != null ? "[" + msg.createdAt() + "] " : "";
                    String name = msg.senderName() != null ? msg.senderName() : "Thành viên";
                    contextBuilder.append(String.format("- %s%s: %s\n", timeStr, name, msg.content()));
                }
            }
        }

        if (contextBuilder.length() == 0) {
            contextBuilder.append("(Chưa có lịch sử tin nhắn trước đó trong nhóm)\n");
        }

        String systemInstruction;
        String userInstruction;

        if (isSummary) {
            systemInstruction = """
                Bạn là ZAi - Trợ lý ảo AI thông minh và tận tâm của ứng dụng nhắn tin Zalo Web clone.
                Nhiệm vụ của bạn là đọc và TÓM TẮT cuộc trò chuyện trong nhóm chat một cách súc tích, chuyên nghiệp, chính xác và dễ đọc.
                
                Định dạng phản hồi bằng Markdown chuẩn:
                ### 📋 Tóm tắt nội dung chính
                (Tóm tắt vắn tắt các chủ đề hoặc vấn đề các thành viên đã thảo luận)
                
                ### 📌 Ý kiến & Quyết định quan trọng
                (Điểm lại các kết luận, thống nhất hoặc ý kiến đóng góp nổi bật giữa các thành viên)
                
                ### ✅ Việc cần làm & Phân công (Action Items)
                (Liệt kê các đầu việc, người nhận việc hoặc thời hạn hoàn thành nếu có. Nếu không có đầu việc cụ thể, ghi: "Không có phân công công việc cụ thể")
                """;

            userInstruction = String.format("""
                Thành viên %s vừa yêu cầu: "%s"
                
                Dưới đây là các tin nhắn gần nhất trong nhóm:
                ---
                %s
                ---
                Hãy tổng hợp và tạo bản tóm tắt cuộc trò chuyện trên thật mạch lạc và hữu ích.
                """, senderName, rawPrompt, contextBuilder);
        } else {
            systemInstruction = """
                Bạn là ZAi - Trợ lý ảo AI thông minh, thân thiện của ứng dụng nhắn tin Zalo Web clone đang tham gia vào nhóm chat.
                Nhiệm vụ của bạn là giải đáp thắc mắc, tư vấn hoặc hỗ trợ các thành viên trong nhóm một cách nhiệt tình, chính xác và súc tích bằng tiếng Việt tự nhiên và định dạng Markdown đẹp mắt.
                """;

            userInstruction = String.format("""
                Thành viên %s trong nhóm hỏi: "%s"
                
                Ngữ cảnh một số tin nhắn gần đây trong nhóm (tham khảo nếu câu hỏi có liên quan đến nội dung thảo luận):
                ---
                %s
                ---
                Hãy trả lời trực tiếp, rõ ràng và có ích cho cả nhóm.
                """, senderName, rawPrompt, contextBuilder);
        }

        String reply;
        try {
            reply = chatClient.prompt()
                    .system(systemInstruction)
                    .user(userInstruction)
                    .call()
                    .content();

            if (reply == null || reply.isBlank()) {
                reply = "ZAi đã nhận được yêu cầu nhưng chưa tạo được câu trả lời. Bạn vui lòng thử lại nhé!";
            }
        } catch (Exception ex) {
            log.error("[Spring AI GroupAssistant] Error: {}", ex.getMessage(), ex);
            reply = "Xin lỗi nhóm, ZAi đang gặp gián đoạn kết nối AI tạm thời. Các bạn vui lòng thử lại sau giây lát nhé!";
        }

        return new GroupAssistantResponse(true, reply, actionType, null);
    }

    public VisionQaResponse processVisionQa(VisionQaRequest request) {
        if (request == null || ((request.imageUrl() == null || request.imageUrl().isBlank())
                && (request.imageBase64() == null || request.imageBase64().isBlank()))) {
            return new VisionQaResponse(false, "Vui lòng cung cấp hình ảnh hoặc URL hình ảnh cần phân tích.", "ERROR");
        }

        String rawPrompt = request.prompt() == null ? "" : request.prompt().trim();
        boolean isOcr = rawPrompt.isBlank()
                || rawPrompt.toLowerCase().contains("ocr")
                || rawPrompt.toLowerCase().contains("trích xuất")
                || rawPrompt.toLowerCase().contains("đọc chữ")
                || rawPrompt.toLowerCase().contains("quét chữ");

        String actionType = isOcr ? "OCR" : "QA";

        String effectivePrompt = isOcr
                ? """
                  Bạn là trợ lý ZAi có khả năng đọc và hiểu thị giác (Multimodal Vision).
                  Hãy trích xuất TOÀN BỘ văn bản chữ tiếng Việt và tiếng Anh có trong hình ảnh này một cách trung thực, rõ ràng và có cấu trúc.
                  - Nếu là hóa đơn / phiếu thu: Hãy lập bảng chi tiết các món/khoản chi và số tiền tổng cộng.
                  - Nếu là tài liệu / bài viết / code: Hãy định dạng Markdown chuẩn, giữ đúng thụt đầu dòng và ngắt dòng.
                  - Nếu là bài tập / câu hỏi: Hãy trích xuất câu hỏi và gợi ý lời giải ngắn gọn.
                  """
                : """
                  Bạn là trợ lý ZAi thông minh của ứng dụng Zalo Web.
                  Dưới đây là một bức ảnh kèm yêu cầu của người dùng:
                  "%s"
                  Hãy quan sát bức ảnh kỹ lưỡng và giải đáp yêu cầu trên một cách chi tiết, chính xác, lịch sự bằng tiếng Việt và định dạng Markdown đẹp mắt.
                  """.formatted(rawPrompt);

        try {
            Media media;
            String rawMime = request.mimeType() != null && !request.mimeType().isBlank()
                    ? request.mimeType()
                    : "image/jpeg";
            if (!rawMime.toLowerCase(Locale.ROOT).startsWith("image/")) {
                return new VisionQaResponse(false, "Chỉ hỗ trợ ảnh cho tính năng vision", "ERROR");
            }
            MimeType mimeType = MimeTypeUtils.parseMimeType(rawMime);

            if (request.imageBase64() != null && !request.imageBase64().isBlank()) {
                String base64 = request.imageBase64().trim();
                if (base64.contains(",")) {
                    base64 = base64.substring(base64.indexOf(",") + 1);
                }
                byte[] decoded = Base64.getDecoder().decode(base64);
                media = new Media(mimeType, new ByteArrayResource(decoded));
            } else {
                String urlStr = request.imageUrl() == null ? "" : request.imageUrl().trim();
                if (!isAllowedImageUrl(urlStr)) {
                    return new VisionQaResponse(false, "URL ảnh không hợp lệ hoặc không được phép", "ERROR");
                }
                URL url = URI.create(urlStr).toURL();
                media = new Media(mimeType, url);
            }

            String reply = chatClient.prompt()
                    .user(u -> u.text(effectivePrompt).media(media))
                    .call()
                    .content();

            if (reply == null || reply.isBlank()) {
                reply = "ZAi đã quét hình ảnh nhưng không phát hiện nội dung hoặc chưa phân tích được. Bạn vui lòng thử ảnh rõ nét hơn nhé!";
            }

            return new VisionQaResponse(true, reply, actionType);
        } catch (Exception e) {
            log.error("[VisionQA] Error analyzing image: {}", e.getMessage(), e);
            return new VisionQaResponse(false, "Không thể phân tích ảnh lúc này: " + e.getMessage(), "ERROR");
        }
    }

    public SmartRepliesResponse generateSmartReplies(SmartRepliesRequest request) {
        if (request == null || request.recentMessages() == null || request.recentMessages().isEmpty()) {
            return new SmartRepliesResponse(true, List.of("Dạ vâng", "Ok bạn", "Để mình xem lại"));
        }

        StringBuilder context = new StringBuilder();
        for (var msg : request.recentMessages()) {
            if (msg != null && msg.content() != null && !msg.content().isBlank()) {
                String role = Boolean.TRUE.equals(msg.isOwn()) ? "Tôi" : (msg.senderName() != null ? msg.senderName() : "Đối phương");
                context.append(role).append(": ").append(msg.content()).append("\n");
            }
        }

        String prompt = """
            Dựa vào đoạn hội thoại chat gần đây:
            %s
            
            Hãy đóng vai người nhận tin ("Tôi") và gợi ý ĐÚNG 3 câu trả lời ngắn gọn, tự nhiên, thân thiện (dưới 10 từ mỗi câu) để người này có thể bấm trả lời ngay.
            Yêu cầu bắt buộc: Trả về duy nhất một mảng JSON các chuỗi, ví dụ: ["Ok bạn nhé", "Để mình kiểm tra lại ngay", "Chiều nay mấy giờ?"]. Không viết thêm bất kỳ chữ nào ngoài JSON.
            """.formatted(context.toString());

        try {
            String raw = chatClient.prompt().user(prompt).call().content();
            if (raw != null) {
                String clean = raw.trim();
                if (clean.startsWith("```")) {
                    clean = clean.replaceAll("(?s)^```[a-zA-Z]*\\s*", "").replaceAll("```$", "").trim();
                }
                List<String> list = objectMapper.readValue(clean, new TypeReference<List<String>>() {});
                if (list != null && !list.isEmpty()) {
                    return new SmartRepliesResponse(true, list.stream().limit(3).toList());
                }
            }
        } catch (Exception e) {
            log.warn("[SmartReplies] Fallback due to parse/call error: {}", e.getMessage());
        }

        return new SmartRepliesResponse(true, List.of("Đồng ý nhé", "Để mình xem lại", "Ok bạn!"));
    }

    public TranslateResponse translateMessage(TranslateRequest request) {
        if (request == null || request.text() == null || request.text().isBlank()) {
            return new TranslateResponse(false, "", "", "unknown", "unknown");
        }

        String text = request.text().trim();
        String targetLang = (request.targetLanguage() != null && !request.targetLanguage().isBlank())
                ? request.targetLanguage().trim().toLowerCase()
                : "auto";

        String targetDesc = switch (targetLang) {
            case "en", "english" -> "tiếng Anh (English)";
            case "vi", "vietnamese" -> "tiếng Việt";
            default -> "tiếng Việt (nếu nguồn là tiếng nước ngoài) hoặc tiếng Anh (nếu nguồn là tiếng Việt)";
        };

        String prompt = """
            Bạn là công cụ dịch thuật chuyên nghiệp, tự nhiên cho ứng dụng chat Zalo.
            Hãy dịch đoạn tin nhắn sau sang %s:
            \"%s\"
            
            Yêu cầu:
            1. Giữ nguyên emoji, định dạng, cách xưng hô thân mật tự nhiên.
            2. Chỉ trả về bản dịch cuối cùng, tuyệt đối không giải thích hay thêm dấu ngoặc kép.
            """.formatted(targetDesc, text);

        try {
            String translated = chatClient.prompt().user(prompt).call().content();
            String clean = translated != null ? translated.trim() : text;
            return new TranslateResponse(true, text, clean, "auto", targetLang);
        } catch (Exception e) {
            log.error("[Translate] Error: {}", e.getMessage(), e);
            return new TranslateResponse(false, text, text, "unknown", targetLang);
        }
    }

    private boolean isSummaryRequest(String prompt) {
        if (prompt == null || prompt.isBlank()) return false;
        String lower = prompt.toLowerCase();
        return lower.contains("tóm tắt") || lower.contains("tổng hợp") ||
               lower.contains("summary") || lower.contains("tổng kết") ||
               lower.contains("review") || lower.contains("điểm tin");
    }

    /**
     * Chặn SSRF: chỉ cho phép https công khai, không trỏ vào localhost/RFC1918/link-local.
     */
    private boolean isAllowedImageUrl(String urlStr) {
        if (urlStr == null || urlStr.isBlank()) {
            return false;
        }
        try {
            URI uri = URI.create(urlStr);
            if (!"https".equalsIgnoreCase(uri.getScheme())) {
                return false;
            }
            String host = uri.getHost();
            if (host == null || host.isBlank()) {
                return false;
            }
            for (InetAddress address : InetAddress.getAllByName(host)) {
                if (address.isAnyLocalAddress()
                        || address.isLoopbackAddress()
                        || address.isLinkLocalAddress()
                        || address.isSiteLocalAddress()
                        || address.isMulticastAddress()) {
                    return false;
                }
            }
            return true;
        } catch (Exception ex) {
            log.warn("[VisionQA] Rejected image URL: {}", ex.getMessage());
            return false;
        }
    }
}
