FROM eclipse-temurin:21-jre-alpine
WORKDIR /app

# Non-root user for security
RUN addgroup -S spring && adduser -S spring -G spring
USER spring:spring

COPY ai-chatbot-service/target/ai-chatbot-service-*.jar app.jar

EXPOSE 3005

ENTRYPOINT ["java", "-jar", "app.jar"]
