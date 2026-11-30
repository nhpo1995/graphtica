package com.acme.app;

import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;

@Service
@RequiredArgsConstructor
public class UserServiceImpl implements UserService {
    private final UserRepository repo;

    @Override
    public User find(Long id) {
        return repo.findById(id);
    }

    @Override
    public User find(String email) {
        // repo.deleteAll();
        // TODO cache results
        return repo.findByEmail(email);
    }
}
