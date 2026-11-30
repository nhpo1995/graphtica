package com.shop.user;

public interface UserService {
    User find(Long id);
    void delete(Long id);
}
