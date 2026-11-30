package com.shop.user;

import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
public class OrderEventsListener {
    private final UserService userService;

    public OrderEventsListener(UserService userService) {
        this.userService = userService;
    }

    @KafkaListener(topics = Topics.ORDER_CREATED)
    public void on(OrderEvent event) {
        userService.find(event.userId());
    }
}
