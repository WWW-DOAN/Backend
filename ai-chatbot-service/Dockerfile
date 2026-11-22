FROM maven:3.9-eclipse-temurin-21-alpine AS builder
WORKDIR /build
COPY ai-chatbot-service/pom.xml .
COPY ai-chatbot-service/.mvn ./.mvn
COPY ai-chatbot-service/src ./src
RUN mvn -B -q -DskipTests package

FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
RUN addgroup -S spring && adduser -S spring -G spring
COPY --from=builder /build/target/ai-chatbot-service-*.jar app.jar
USER spring:spring
EXPOSE 3005
ENTRYPOINT ["java", "-jar", "app.jar"]
