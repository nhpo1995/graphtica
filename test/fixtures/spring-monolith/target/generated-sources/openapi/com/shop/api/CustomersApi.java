package com.shop.api;

import java.util.List;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;

@RequestMapping("/api")
public interface CustomersApi {
    @GetMapping("/customers")
    List<String> list();
}
