package com.shop.web;

import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import org.springframework.web.bind.annotation.GetMapping;

@Retention(RetentionPolicy.RUNTIME)
@GetMapping
public @interface AdminGet {
    String value() default "";
}
