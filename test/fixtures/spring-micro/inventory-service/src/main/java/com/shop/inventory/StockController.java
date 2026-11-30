package com.shop.inventory;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/stock")
public class StockController {
    @GetMapping("/{sku}")
    public Stock get(@PathVariable String sku) {
        return new Stock(sku, 0);
    }
}
