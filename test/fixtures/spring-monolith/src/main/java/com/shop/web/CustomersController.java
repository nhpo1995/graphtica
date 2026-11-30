package com.shop.web;

import com.shop.api.CustomersApi;
import java.util.List;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CustomersController implements CustomersApi {
    @Override
    public List<String> list() {
        return List.of();
    }
}
