package com.shop.service;

import com.shop.domain.Order;
import com.shop.web.OrderRequest;

public interface OrderService {
    Order find(Long id);
    Order create(OrderRequest request);
}
