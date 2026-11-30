package com.shop.order;

import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

@Service
@RequiredArgsConstructor
public class OrderServiceImpl implements OrderService {
    private final UserClient userClient;
    private final KafkaTemplate<String, Object> kafkaTemplate;
    private final RestTemplate restTemplate;

    @Value("${inventory.url}")
    private String inventoryUrl;

    @Value("${app.audit-topic}")
    private String auditTopic;

    @Override
    public Order create(OrderRequest request) {
        UserDto user = userClient.get(request.userId());
        // userClient.delete(request.userId());
        Stock stock = restTemplate.getForObject(inventoryUrl + "/inventory/api/stock/" + request.sku(), Stock.class);
        kafkaTemplate.send("order-created", new OrderEvent(user.id()));
        kafkaTemplate.send(auditTopic, request);
        return new Order();
    }

    @Override
    public Order create(OrderRequest request, boolean dryRun) {
        return dryRun ? new Order() : create(request);
    }

    @Override
    public Order find(Long id) {
        return new Order();
    }

    public Charge charge(ChargeRequest req) {
        return restTemplate.postForObject("https://api.stripe.com/v1/charges", req, Charge.class);
    }
}
