package com.shop.web;

import com.shop.domain.Order;
import com.shop.service.OrderService;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/orders")
public class OrderController {
    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @GetMapping("/{id}")
    public Order get(@PathVariable Long id) {
        return orderService.find(id);
    }

    @PostMapping
    public Order create(@RequestBody OrderRequest request) {
        return orderService.create(request);
    }

    @RequestMapping(value = "/search", method = RequestMethod.GET)
    public Order search(@RequestParam String q) {
        return orderService.find(Long.valueOf(q));
    }

    @AdminGet("/stats")
    public String stats() {
        return "ok";
    }
}
