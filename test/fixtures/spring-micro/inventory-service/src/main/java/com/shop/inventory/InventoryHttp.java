package com.shop.inventory;

import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.service.annotation.GetExchange;
import org.springframework.web.service.annotation.HttpExchange;

@HttpExchange("http://user-service")
public interface InventoryHttp {
    @GetExchange("/users/{id}")
    UserDto get(@PathVariable Long id);
}
