package com.acme.app;

import com.acme.common.BaseEntity;

public class User extends BaseEntity {
    private String name;

    /** Display name. Used in UI. */
    public String getName() {
        return name;
    }
}
