package com.acme.app;

public interface UserService {
    User find(Long id);

    User find(String email);
}
