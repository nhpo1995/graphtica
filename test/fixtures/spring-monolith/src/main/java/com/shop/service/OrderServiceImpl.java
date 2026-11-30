package com.shop.service;

import com.shop.domain.Order;
import com.shop.repo.OrderRepository;
import com.shop.web.OrderRequest;
import org.springframework.stereotype.Service;

@Service
public class OrderServiceImpl implements OrderService {
    private final OrderRepository orderRepository;

    public OrderServiceImpl(OrderRepository orderRepository) {
        this.orderRepository = orderRepository;
    }

    @Override
    public Order find(Long id) {
        return orderRepository.findById(id).orElseThrow();
    }

    @Override
    public Order create(OrderRequest request) {
        return orderRepository.save(new Order());
    }
}
