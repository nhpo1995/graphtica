package com.shop.order;

public interface OrderService {
    Order create(OrderRequest request);
    Order create(OrderRequest request, boolean dryRun);
    Order find(Long id);
}
